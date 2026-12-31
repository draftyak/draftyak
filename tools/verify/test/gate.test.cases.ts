import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { biomeNegations, reservedWord } from "../../../reserved-tests.ts";
import { gateCli, NODE_LINE, NODE_VERSION, startCheckLines, USAGE } from "../gate.ts";
import { PINNED_FILES, type PinnedFile } from "../lib/allowed.ts";
import {
	GATE_FAILED,
	HELPERS,
	START_CHECK,
	START_STOP_LINE,
	startLines,
} from "../lib/bootstrap.ts";
import {
	GATE_CHECKS,
	GATE_ROOT_ENV,
	type GateCheck,
	type GateOptions,
	type GateResult,
	gateWith,
	LEFTOVER_STOP_LINE,
	movesCache,
	ROOT_SCRIPTS,
	rootScriptsHeld,
	runGate,
	SCRIPT_RULES,
	scriptCommands,
	scriptsUnsupported,
} from "../lib/gate.ts";
import { checkInstallInputs, INSTALL_STOP_LINE, type InstallRule } from "../lib/hooks.ts";
import { runtimeSpecifiers, scanModule } from "../lib/imports.ts";
import {
	lockfileProblems,
	packageDirs,
	packageInputs,
	REVIEWED_ENV,
	regularListed,
	toolPin,
} from "../lib/listing.ts";
import { Checkout, type FsOps, nodeFs, TEXT_LIMIT } from "../lib/safe-fs.ts";
import { capture } from "../lib/spawn.ts";
import { approvedManager, approvedWorkspace, repeatedKey } from "../lib/workspace-policy.ts";
import { isObject, parseJson, STOP_LINE } from "../reserved-tripwire.ts";
import { afterAll, afterEach, beforeAll, describe, it } from "./parts.ts";
import {
	canLink,
	copyOwn,
	fixtureBiome,
	fixtureFactory,
	gitEnvOf,
	keepsFactory,
	type LibraryChange,
	mutatedLibrary,
	ownPackageManager,
	ownRepo,
	ownWorkspace,
	readerSpy,
	realGit,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
	word,
} from "./temp-repo.ts";

// The input gate on synthetic checkouts. Reserved words are built at run time and every compared
// path is scrubbed, so a failure prints neither a word nor a fixture path.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const w = word();
const foldsCase = process.platform === "win32" || process.platform === "darwin";
const symlinks = canLink("file") && canLink("dir");
const NO_SYMLINKS =
	"file and folder symlinks need Developer Mode or elevation on this Windows host";
// The fixture's allowed root and document, which nothing may read.
const root = `spikes/zz-${w}/`;
const doc = `docs/notes/${w}.md`;
// A root manifest with the repository's own pnpm pin and the root scripts a workflow starts, with
// `scripts` added or changed (undefined leaves one out).
const rootManifest = (scripts: Readonly<Record<string, string | undefined>> = {}): string =>
	`${JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: ownPackageManager, scripts: { ...ROOT_SCRIPTS, ...scripts } })}\n`;
// The file each of those root scripts runs (node <file> ...), which node's file word must name.
const ROOT_FILES: readonly string[] = Object.values(ROOT_SCRIPTS).map(
	(script) => script.split(" ")[1] ?? "",
);
const BASE: Readonly<Record<string, string>> = {
	...Object.fromEntries(ROOT_FILES.map((rel) => [rel, "export {};\n"])),
	"pnpm-workspace.yaml": ownWorkspace,
	"package.json": rootManifest(),
	"biome.json": fixtureBiome,
	"packages/a/package.json": '{ "name": "a" }\n',
	"packages/a/tsconfig.json": '{ "include": ["**/*.ts"] }\n',
	"vitest.shared.ts": fixtureFactory,
	"packages/a/vitest.config.ts":
		'import { vitestConfig } from "../../vitest.shared.ts";\n\nexport default vitestConfig();\n',
	"packages/a/src/index.ts": 'import { b } from "./b.ts";\n\nexport const a = b;\n',
	"packages/a/src/b.ts": "export const b = 1;\n",
	"packages/a/test/a.test.ts": 'import { a } from "../src/index.ts";\n\nvoid a;\n',
	"crates/r/Cargo.toml": '[package]\nname = "r"\nversion = "0.0.0"\n',
	"crates/r/src/lib.rs": "mod m;\n",
	"crates/r/src/m.rs": "pub fn m() {}\n",
	"tools/verify/steps/ok.ts": "export const step = {};\n",
	"spikes/s1/README.md": "s1\n",
	"docs/notes.md": "notes\n",
};
// BASE's project, set to emit nothing: where one emits, refs-config also refuses each folder link
// and each path naming a reserved word that the index doesn't hold, though nothing names it.
const NO_EMIT: Readonly<Record<string, string>> = {
	"packages/a/tsconfig.json": '{ "compilerOptions": { "noEmit": true }, "include": ["**/*.ts"] }\n',
};
// A root biome.json with `fields` and the reserved negations, which the gate holds every root one to.
const rootBiome = (fields: Readonly<Record<string, unknown>>): string =>
	`${JSON.stringify({ ...fields, files: { includes: ["**", ...biomeNegations] } })}\n`;
const HELD: Readonly<Record<string, string>> = {
	[`${root}package.json`]: '{ "name": "held" }\n',
	[`${root}src/index.ts`]: "export {};\n",
	[doc]: "doc\n",
};

interface Fixture {
	readonly files?: Readonly<Record<string, string>>;
	// BASE files left out.
	readonly without?: readonly string[];
	// Written after the commit, after their ignore patterns.
	readonly ignored?: Readonly<Record<string, string>>;
	readonly untracked?: Readonly<Record<string, string>>;
	readonly held?: boolean;
	// The gate's own files, copied from this repository.
	readonly entry?: boolean;
	// The gate's list of pinned files on this checkout; none unless given.
	readonly pinned?: readonly PinnedFile[];
}

const pinnedOf = new WeakMap<TempRepo, readonly PinnedFile[]>();

function fixture(tree: Fixture = {}): TempRepo {
	const repo = tempRepo();
	repos.push(repo);
	pinnedOf.set(repo, tree.pinned ?? []);
	if (tree.entry === true) copyOwn(repo, ENTRY);
	const held = tree.held === false || tree.entry === true ? {} : HELD;
	const base = Object.entries(BASE).filter(([file]) => !tree.without?.includes(file));
	for (const [file, text] of Object.entries({
		...Object.fromEntries(base),
		...held,
		...tree.files,
	})) {
		repo.write(file, text);
	}
	repo.commit();
	const ignored = Object.keys(tree.ignored ?? {});
	if (ignored.length > 0) repo.ignore(...ignored);
	for (const [file, text] of Object.entries({ ...tree.ignored, ...tree.untracked })) {
		repo.write(file, text);
	}
	return repo;
}

const inHeld = (rel: string): boolean =>
	reservedWord.test(rel) || rel.toLowerCase().startsWith(root.toLowerCase());

interface Run {
	readonly result: GateResult;
	readonly opens: readonly string[];
	readonly readdirs: readonly string[];
	readonly refused: readonly string[];
	readonly calls: readonly { command: string; args: readonly string[] }[];
}

// The gate's modules: the real library's, or a mutated copy's, whose objects never meet the real
// ones.
interface GateLibrary {
	readonly runGate: typeof runGate;
	readonly gateWith: typeof gateWith;
	readonly nodeFs: FsOps;
}

const REAL: GateLibrary = { runGate, gateWith, nodeFs };

// A copy of the gate's library with `changes` made, each module loaded from the copy's own files.
async function copyWith(changes: readonly LibraryChange[]): Promise<GateLibrary> {
	const at = mutatedLibrary(copies, changes);
	const lib = (await import(at("tools/verify/lib/gate.ts"))) as typeof import("../lib/gate.ts");
	const safe = (await import(
		at("tools/verify/lib/safe-fs.ts")
	)) as typeof import("../lib/safe-fs.ts");
	return { runGate: lib.runGate, gateWith: lib.gateWith, nodeFs: safe.nodeFs };
}

// A change that has parseJson take a key given twice in one object, which it refuses the whole file
// for: a copy with it shows what the gate's own checks say of such a file.
const KEY_TWICE: LibraryChange = {
	file: "tools/verify/reserved-tripwire.ts",
	from: "if (keys.has(key)) throw new Unparsable();",
	to: "",
};

// The gate with a reader spy that refuses (and records) every open of a held path or of `forbidden`,
// and a spawn spy that answers git's listing calls with the repository's real git. `library` runs
// the gate: the real one, or a mutated copy.
async function gate(
	repo: TempRepo,
	options: {
		checks?: readonly GateCheck[];
		names?: boolean;
		forbidden?: (rel: string) => boolean;
		fs?: FsOps;
		library?: GateLibrary;
	} = {},
): Promise<Run> {
	const library = options.library ?? REAL;
	const forbidden = (rel: string): boolean => inHeld(rel) || (options.forbidden?.(rel) ?? false);
	const spy = readerSpy(repo.dir, forbidden, options.fs ?? library.nodeFs);
	const children = spawnSpy(realGit(repo));
	const gateOptions: GateOptions = {
		root: repo.dir,
		names: options.names ?? false,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git: children.git,
		allowedRoots: [root],
		allowedDocs: [doc],
		pinnedFiles: pinnedOf.get(repo) ?? [],
	};
	const result = await (options.checks === undefined
		? library.runGate(gateOptions)
		: library.gateWith(options.checks, gateOptions));
	const { opens, readdirs, refused } = spy;
	return { result, opens, readdirs, refused, calls: children.calls };
}

// The lines a run printed, scrubbed.
const shown = (run: Run): string[] => run.result.lines.map(scrub);
// A leftover's line: an ignored file a reference or a scan reaches, named with or without --names.
const LEFTOVER =
	/^reserved tripwire: (.+?) is ignored, and a listed file or a tool's scan reaches it \(a build or a test may have left it\): remove it, or add it to the index$/;
// The paths the leftover lines name, in order.
const leftoversOf = (lines: readonly string[]): string[] =>
	lines.flatMap((line) => LEFTOVER.exec(line)?.slice(1, 2) ?? []);
const STOPS: readonly string[] = [STOP_LINE, LEFTOVER_STOP_LINE];
// The count lines without their counts.
const uncounted = (lines: readonly string[]): string[] =>
	lines
		.filter((line) => !STOPS.includes(line) && !LEFTOVER.test(line))
		.map((line) => line.replace(/^(reserved \w+: )\d+ /, "$1"));
// The line a run printed for a check, by its count line; with --names, its names too.
const lineOf = (run: Run, check: string): string =>
	shown(run).find((line) => uncounted([line])[0]?.startsWith(LINE[check] ?? "-") === true) ?? "";
// No path and no reserved word: what every count-only line must be.
const neutral = (lines: readonly string[]): boolean =>
	lines.every((line) => !/[\\/]/.test(line) && !reservedWord.test(line));
// Only git's own listing calls started: nothing was built, tested or run.
const onlyListing = (run: Run): boolean =>
	run.calls.length === 3 &&
	run.calls.every(
		({ command, args }) =>
			command === "git" &&
			args[0] === "-c" &&
			args[1] === "core.fsmonitor=false" &&
			(args[2] === "rev-parse" || args[2] === "ls-files"),
	);

// A root lockfile as pnpm writes it: the header, then `importers` (lines below importers:).
const LOCK_HEAD = [
	"lockfileVersion: '9.0'",
	"",
	"settings:",
	"  autoInstallPeers: true",
	"  excludeLinksFromLockfile: false",
	"",
];
const lockOf = (...importers: readonly string[]): string =>
	[...LOCK_HEAD, "importers:", "", "  .: {}", "", ...importers, ""].join("\n");

// Each check's count line without its count.
const LINE: Readonly<Record<string, string>> = {
	kinds:
		"reserved tripwire: listed path(s) aren't a regular file in real folders of this checkout (a link, junction, redirect, hard link, folder, special file, or one that couldn't be checked); none of them was read",
	G1: "reserved tripwire: path(s) name a reserved word outside the allowed reserved roots, or spell it in upper case",
	G6: "reserved tripwire: ordinary file(s) point at a reserved path or into an allowed reserved root",
	G10a: "reserved tripwire: file(s) or folder(s) couldn't be read; nothing about them was checked",
	"refs-rust":
		"reserved tripwire: file(s) that Rust mod, #[path] or include! declarations name aren't regular, listed files of this checkout, lie outside it or name a reserved word, or a Rust source names one in a form this check doesn't follow; none of them was read",
	"refs-cargo":
		"reserved tripwire: file(s) or folder(s) that Cargo manifests or .cargo configs name aren't regular, listed files in real folders of this checkout or lie outside it, or a manifest, .cargo config or toolchain file couldn't be parsed or sets a key or form this check doesn't follow; none of them was read",
	"refs-modules":
		"reserved tripwire: file(s) or folder(s) that module specifiers (relative, absolute or a workspace package's name), JSDoc and triple-slash references, test mocks, Worker starts or runner configs name, or the package.json a # specifier resolves through, aren't regular, listed files in real folders of this checkout or lie outside it, or a module names one in a form this check doesn't follow or can't read to its end, or a runner config or a module it reads uses Proxy, whose keys this check can't see (write the object out with its keys instead); none of them was read",
	"refs-config":
		"reserved tripwire: file(s) or folder(s) that package.json specs, scripts, entry points and imports maps (a subpath pattern's matches among them, which must be in the index, and a workspace package an imports target names), tsconfig fields, Biome configs' extends and plugins, the configs a tool loads by name (tsdown's among them), HTML URLs, import maps and inline scripts, or CSS references name aren't regular, listed files in real folders of this checkout or lie outside it, or a config can't be read or names one in a form this check doesn't follow; none of them was read",
	"pinned-files":
		"reserved tripwire: pinned file(s), the only ordinary ones that may connect to a reserved package or crate, aren't as the reviewed list (PINNED_FILES in allowed.ts) holds them (missing on a branch that should hold them, untracked, no regular file, spelled or filled otherwise, here before their branch, or in another form than a connection's), or are an entry of another form or out of order there, or connect a package whose package.json or turbo.json would start more than the connection does, or are a Rust file whose crate isn't here or that no listed Cargo.toml holds in its src, or lead to file(s) in an allowed reserved root that this gate would refuse in ordinary code",
	"scan-pnpm":
		"reserved tripwire: workspace package folder(s) or manifest(s) that pnpm and turbo read aren't regular, listed files in real folders, or are a manifest form this check doesn't read; none of them was read",
	"scan-tsc":
		"reserved tripwire: file(s) or folder(s) tsc would pick up from a project's include folders aren't regular, listed files in real folders, or a project can't be read in the forms this check follows, or its include leaves this checkout or reaches an allowed reserved root; none of them was read",
	"scan-vitest":
		"reserved tripwire: file(s) or folder(s) Vitest, Vite, Babel or Biome would pick up from a package folder or a runner config's include and projects globs aren't regular, listed files in real folders, or are a PostCSS, Babel, browserslist or .env file, which no check here reads, or a node_modules entry below one, from which Node and Vite would resolve a package before the install's, or a projects glob matches a file that isn't a runner config; none of them was read",
	"scan-cargo":
		"reserved tripwire: file(s) or folder(s) Cargo or rustup would pick up from a crate's folders aren't regular, listed files in real folders, or a workspace's glob member leaves this checkout, reaches into an allowed reserved root or takes a form this check doesn't follow; none of them was read",
	"scan-verify":
		"reserved tripwire: step or profile file(s) verify would load aren't regular, listed files in real folders; none of them was read",
	"scan-prefetch":
		"reserved tripwire: spike folder(s) or prefetch script(s) pnpm m0:prefetch would run aren't regular, listed files in real folders; none of them was read",
	"scan-biome":
		"reserved tripwire: Biome config(s), tsconfig or package.json file(s) that Vite and Node read from a module's folder or one above it, file(s) in a __mocks__ folder, which Vitest's mocker loads in a module's place, or link(s) and folder(s) Biome could follow, in a folder Biome scans outside the package folders, aren't regular, listed files in real folders, or are a Babel or browserslist file, which no check here reads, or a node_modules entry elsewhere below the root, from which Node and Vite would resolve a package before the install's; none of them was read",
	npmrc:
		"reserved tripwire: .npmrc path(s) in the root, a package folder or a folder above one; pnpm takes settings from them, node-options among them, before anything it starts; none of them was read",
	pnpmfile:
		"reserved tripwire: .pnpmfile path(s) in the root, a package folder or a folder above one; pnpm loads them on every command it runs, an install among them; none of them was read",
	"workspace-files":
		"reserved tripwire: pnpm-workspace file(s) other than the root's workspace file, in the root, a package folder or a folder above one; pnpm started below one takes its settings, nodeOptions and scriptShell among them; none of them was read",
	"turbo-configs":
		"reserved tripwire: turbo config or cache path(s) in the root or a package folder aren't a listed regular turbo.json, or are a turbo.jsonc, another turbo.json name, the root's .turbo config file or a listed path in the root's .turbo folder, whose cache turbo restores a task's outputs from in place of running it, or are a listed turbo.json anywhere that doesn't parse, holds a key twice in one object, of which turbo reads only the last, sets cacheDir though it isn't the root's, is the root's and doesn't set cacheDir to that cache, holds env lists other than the reviewed ones for its folder, which give a task its variables, or a task keyed for one package, which turbo runs there in place of the task's own, or sets a futureFlags key, whose features no check here follows; turbo reads them for every task it runs; none of them was read but such a turbo.json",
	"tool-configs":
		"reserved tripwire: tsconfig, PostCSS, Babel, browserslist, Biome, .env or package.json file(s) that tsc, Vite, Babel or Biome load by name in the root, a package folder, a folder above one, beside a runner config or in a folder above one aren't a listed regular file, or are a PostCSS, Babel, browserslist or .env file, which no check here reads, or a node_modules entry in a folder above a package folder or in or above a runner config's folder, from which Node and Vite would resolve a package before the install's, or are a listed PostCSS or .env file anywhere else below the root, a listed .env file in the root but the reviewed .env.live.example, or any folder named like an .env file that holds a listed path, since a config can point Vite at any folder, the root among them, and a mode at a file inside such a folder; none of them was read but such an .env.live.example, to hash it",
	"command-shadows":
		"reserved tripwire: entry(ies) in the root or a package folder are named for a command started there (node, pnpm, npm, git or a script's first word) with an extension cmd.exe runs, which it would run from that folder in place of the tool on PATH, or are listed in a node_modules folder, whose .bin pnpm puts first on a script's PATH, or are a package.json whose script this check doesn't follow: a script that isn't a string or a scripts field that isn't an object, which pnpm still runs; a command other than node, pnpm, tsc, vitest, biome, tsdown and tauri, or one of them with an argument it doesn't pin; a command started by a path, which cmd.exe looks up there too; a %, which cmd.exe expands before it splits the line, or a ^ outside double quotes, which cmd.exe uses up before it parses each side of a pipe again; a ;, a parenthesis or a single quote outside double quotes, which cmd.exe reads as text where sh ends a command or quotes a word; a > outside double quotes, as cmd.exe also ends a redirection's target at a comma or = and gives the command the rest; or a form sh or cmd.exe reads differently from this check (an expansion, a glob, a backslash, a quote inside a word, an assignment, an input redirection or a character outside printable ASCII); none of them was read",
	"root-scripts":
		"reserved tripwire: root manifest(s) don't hold each script a workflow starts in the root (verify, build and fetch-node) once, as reviewed, or hold a pre or post script for one of them, which pnpm runs around it",
	"workspace-file":
		"reserved tripwire: workspace file(s) aren't a listed regular file in the approved form; pnpm takes settings from it, nodeOptions and scriptShell among them, before anything it starts",
	"package-manager":
		"reserved tripwire: root manifest(s) aren't a listed regular file that pins the approved pnpm once, in packageManager and in devEngines.packageManager where set; Corepack and pnpm start the package manager it names",
	lockfile:
		"reserved tripwire: lockfile(s) aren't a listed regular file in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root; pnpm installs and links what the root one names, the bins of each package it marks and of each dependency's required peers among them",
	"biome-root":
		"reserved tripwire: root Biome config(s) aren't one listed regular biome.json whose files.includes holds the reserved negations, which extends no other config and leaves its linter and formatter on; Biome would lint and format reserved files without the negations, and check nothing a config it reads turns off",
};

// A refusal with exactly `lines` (counts left out) and a leftover line for each of `leftovers`, then
// `stop` once and last: by default the leftover stop line when there are leftovers, as when nothing
// else is refused. Nothing else named, nothing held opened, and no child but git's listing.
function refusedWith(
	run: Run,
	lines: readonly string[],
	leftovers: readonly string[] = [],
	stop: string = leftovers.length > 0 ? LEFTOVER_STOP_LINE : STOP_LINE,
): void {
	expect(run.result.ok).toBe(false);
	expect(uncounted(shown(run))).toEqual(lines);
	expect(leftoversOf(shown(run))).toEqual(leftovers);
	expect(shown(run).filter((item) => STOPS.includes(item)).length).toBe(1);
	expect(run.result.lines.at(-1)).toBe(stop);
	expect(neutral(run.result.lines.filter((line) => !LEFTOVER.test(line)))).toBe(true);
	expect(run.refused).toEqual([]);
	expect(onlyListing(run)).toBe(true);
}

const passed = (run: Run): void => {
	expect(shown(run)).toEqual([expect.stringMatching(/^reserved check: /)]);
	expect(run.result.ok).toBe(true);
};

const at = (repo: TempRepo, rel: string): string => path.join(repo.dir, ...rel.split("/"));

describe("a passing checkout", () => {
	it("passes with one check line, reading no held file and starting nothing but git's listing", async () => {
		const run = await gate(fixture());
		passed(run);
		expect(run.result.lines[0]).toMatch(
			/^reserved check: \d+ path\(s\), 0 untracked file\(s\), \d+ folder\(s\), 1 Cargo file\(s\), 2 Rust source\(s\) and \d+ module\(s\) and config\(s\) checked, with their folders, references and scanned folders; no problem found in them$/,
		);
		expect(run.opens.some(inHeld)).toBe(false);
		expect(run.refused).toEqual([]);
		expect(onlyListing(run)).toBe(true);
		expect(run.result.tracked.length).toBe(Object.keys({ ...BASE, ...HELD }).length);
		expect(run.result.listing?.untracked).toEqual([]);
	});

	it("counts a tracked file that is missing from the tree, and never opens it", async () => {
		const repo = fixture();
		rmSync(at(repo, "packages/a/src/b.ts"));
		const run = await gate(repo);
		passed(run);
		expect(run.opens.includes("packages/a/src/b.ts")).toBe(false);
	});

	it("gives the workspace's package names on a pass, the allowed root's package left out", async () => {
		const run = await gate(fixture());
		passed(run);
		const names = scrub(JSON.stringify([...(run.result.packages ?? [])]));
		expect(names).toBe(JSON.stringify([["a", "packages/a"]]));
	});
});

describe("refusals before any read or child start", () => {
	it("refuses an untracked helper holding a literal path into the allowed root", async () => {
		const helper = `import "../../../${root}src/index.ts";\n`;
		const run = await gate(fixture({ untracked: { "packages/a/src/helper.ts": helper } }));
		refusedWith(run, [LINE.G6 ?? "", LINE["refs-modules"] ?? ""]);
		expect(run.opens.some(inHeld)).toBe(false);
	});

	// Each case's fixture refused by its checks alone, counts only and naming none, and with --names
	// naming its first file as unsupported on each check's line.
	async function refusedAsUnsupported(
		cases: readonly (readonly [
			string,
			Readonly<Record<string, string>>,
			string | readonly string[],
		])[],
	): Promise<void> {
		for (const [label, files, checks] of cases) {
			const lines = [checks].flat().map((check) => LINE[check] ?? "");
			const repo = fixture({ files });
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			// --names says which file, and why.
			const named = shown(await gate(repo, { names: true })).filter((line) => line !== STOP_LINE);
			const file = Object.keys(files)[0] ?? "";
			expect([label, named.map((line) => line.endsWith(`: ${file} (unsupported)`))]).toEqual([
				label,
				lines.map(() => true),
			]);
		}
	}

	it("refuses a redirection it doesn't follow, in an imports map, a glob import, a Biome config, a toolchain file or a .cargo config, naming none", async () => {
		await refusedAsUnsupported([
			[
				"an imports pattern with two stars",
				{ "packages/a/package.json": '{ "name": "a", "imports": { "#x/*": "./gen/*/*.js" } }\n' },
				"refs-config",
			],
			[
				"a glob import inside the checkout",
				{ "packages/a/src/glob.ts": 'export const m = import.meta.glob("./*.ts");\n' },
				"refs-modules",
			],
			["a toolchain path", { "rust-toolchain.toml": '[toolchain]\npath = "./tc"\n' }, "refs-cargo"],
			[
				"a .cargo config wrapper",
				{ "crates/r/.cargo/config.toml": '[build]\nrustc-wrapper = "./wrap.sh"\n' },
				"refs-cargo",
			],
		]);
		// A nested Biome config that isn't a root one in a folder the root config leaves out is
		// biome-root's too.
		const nested = fixture({
			files: { "tools/x/.biome.json": '{ "root": false, "extends": ["@scope/config/biome"] }\n' },
		});
		const lines = [LINE["refs-config"] ?? "", LINE["biome-root"] ?? ""];
		refusedWith(await gate(nested), lines);
		expect(uncounted(shown(await gate(nested, { names: true })))).toEqual(
			lines.map((line) => `${line}: tools/x/.biome.json (unsupported)`),
		);
		// The root config extending a package's is biome-root's too, as any extends of it is.
		const root = fixture({
			files: { "biome.json": rootBiome({ extends: ["@scope/config/biome"] }) },
		});
		refusedWith(await gate(root), lines);
		expect(uncounted(shown(await gate(root, { names: true })))).toEqual(
			lines.map((line) => `${line}: biome.json (unsupported)`),
		);
	});

	it("refuses a module form the module reader doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a triple-slash attribute tsc doesn't read",
				{ "packages/a/src/x.ts": "/// <reference foo='x' />\nexport {};\n" },
				"refs-modules",
			],
			[
				"a Worker started from a path string",
				{ "packages/a/src/w.ts": 'new Worker("./w.js");\nexport {};\n' },
				"refs-modules",
			],
			[
				"a specifier no grammar takes",
				{ "packages/a/src/x.ts": 'import "@/x";\nexport {};\n' },
				"refs-modules",
			],
			[
				"a runner config alias",
				{ "packages/a/vitest.config.ts": "export default { resolve: { alias: { x: './y' } } };\n" },
				"refs-modules",
			],
			[
				"a computed import outside the reviewed table",
				{ "packages/a/src/c.ts": "export const load = (p: string) => import(p);\n" },
				"refs-modules",
			],
		]);
	});

	it("refuses a stylesheet or page form the markup readers don't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a CSS string URL function",
				{ "packages/a/src/a.css": ".a { background: image-set('./a.png' 1x); }\n" },
				"refs-config",
			],
			[
				"an HTML attribute the reader doesn't know",
				{ "packages/a/index.html": "<div foo='x'></div>\n" },
				"refs-config",
			],
		]);
	});

	// pnpm reads package.yaml and package.json5 as a package's manifest; no check here reads them.
	it("refuses a manifest form these checks don't read, at the gate and in the pre-install check, naming none", async () => {
		const files = { "packages/b/package.yaml": "name: b\n" };
		await refusedAsUnsupported([["a manifest form this check doesn't read", files, "scan-pnpm"]]);
		const repo = fixture({ files });
		const run = await gate(repo);
		expect(installLines(repo, run.result.listing, ["manifests"], true)).toEqual([
			"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: packages/b/package.yaml",
			INSTALL_STOP_LINE,
		]);
	});

	// A launcher looks turbo up from the root, and Node answers a lookup of the root's own name through
	// its exports first.
	it("refuses a root manifest named turbo whose exports give its package.json, which a launcher's lookup of turbo would take, naming none", async () => {
		const own = {
			name: "turbo",
			private: true,
			type: "module",
			packageManager: ownPackageManager,
			scripts: ROOT_SCRIPTS,
			exports: { "./package.json": "./package.json" },
		};
		const repo = fixture({ files: { "package.json": `${JSON.stringify(own)}\n` } });
		refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
			`${LINE["refs-config"]}: package.json (unsupported)`,
		]);
	});

	it("refuses a dependency spec in a form this check doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a dependency spec in a form this check doesn't follow",
				{ "packages/a/package.json": '{ "name": "a", "dependencies": { "x": "github:a/b" } }\n' },
				"refs-config",
			],
		]);
	});

	// The importer entry pnpm writes for each spec, tracked beside it: a frozen install links what the
	// lockfile names.
	it("refuses a workspace: spec into an ignored folder and a link: spec from the home folder even with a lockfile that matches, never reading the folder", async () => {
		const lock = (spec: string, version: string): string =>
			[
				"lockfileVersion: '9.0'",
				"",
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
				"",
				"importers:",
				"",
				"  .: {}",
				"",
				"  packages/a:",
				"    dependencies:",
				"      x:",
				`        specifier: ${spec}`,
				`        version: ${version}`,
				"",
			].join("\n");
		const cases = [
			["link:~/pkg", "link:../../../../home/pkg", "outside"],
			["workspace:../../../outside/pkg", "link:../../../outside/pkg", "outside"],
			["workspace:../../vendor/x", "link:../../vendor/x", "unsupported"],
		] as const;
		const forbidden = (rel: string): boolean => rel.startsWith("vendor/");
		for (const [spec, version, kind] of cases) {
			const repo = fixture({
				files: {
					"packages/a/package.json": `${JSON.stringify({ name: "a", dependencies: { x: spec } })}\n`,
					"pnpm-lock.yaml": lock(spec, version),
				},
				ignored: { "vendor/x/package.json": '{ "name": "x" }\n', "vendor/x/index.js": "" },
			});
			// The lockfile links each into a folder that isn't the workspace package of its name, whose
			// own manifest scan-biome holds.
			refusedWith(await gate(repo, { forbidden }), [
				LINE["refs-config"] ?? "",
				LINE["scan-biome"] ?? "",
				LINE.lockfile ?? "",
			]);
			const named = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
			expect([spec, named.endsWith(`: packages/a/package.json (${kind})`)]).toEqual([spec, true]);
		}
	});

	it("refuses a lockfile that links a dependency under another name than its target's, which a frozen install would link there, never reading the target", async () => {
		const app = { name: "@x/app", private: true, dependencies: { "@x/alias": "workspace:*" } };
		const lock = lockOf(
			"  packages/app:",
			"    dependencies:",
			"      '@x/alias':",
			"        specifier: workspace:*",
			"        version: link:../lib",
		);
		const repo = fixture({
			files: {
				"packages/app/package.json": `${JSON.stringify(app)}\n`,
				"packages/lib/package.json": '{ "name": "@x/lib" }\n',
				"pnpm-lock.yaml": lock,
			},
			ignored: { "packages/lib/gen/deep.js": "export {};\n" },
		});
		const forbidden = (rel: string): boolean => rel.startsWith("packages/lib/gen");
		refusedWith(await gate(repo, { forbidden }), [LINE.lockfile ?? ""]);
		const named = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
		expect(named.endsWith(": pnpm-lock.yaml (unsupported)")).toBe(true);
	});

	// A frozen install links the bins of each dependency's required peers into node_modules/.bin from
	// the peers' own manifests, whatever the lockfile marks: a bin named node there runs in node's place.
	it("refuses a lockfile whose dependency installs a required peer that isn't a reviewed one, at the gate and in the pre-install check", async () => {
		const lock = [
			...LOCK_HEAD,
			"importers:",
			"",
			"  .:",
			"    devDependencies:",
			"      carrier:",
			"        specifier: 1.0.0",
			"        version: 1.0.0(node@22.0.0)",
			"",
			"packages:",
			"",
			"  carrier@1.0.0:",
			"    resolution: {integrity: sha512-Qx0=}",
			"    peerDependencies:",
			"      node: '*'",
			"",
			"  node@22.0.0:",
			"    resolution: {integrity: sha512-Qx0=}",
			"",
			"snapshots:",
			"",
			"  carrier@1.0.0(node@22.0.0):",
			"    dependencies:",
			"      node: 22.0.0",
			"",
			"  node@22.0.0: {}",
			"",
		].join("\n");
		const repo = fixture({ files: { "pnpm-lock.yaml": lock } });
		const run = await gate(repo);
		expect(uncounted(shown(run))).toEqual([LINE.lockfile]);
		refusedWith(run, [LINE.lockfile ?? ""]);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": pnpm-lock.yaml (unsupported)")).toBe(true);
		expect(installLines(repo, run.result.listing, ["lockfile"], true)).toEqual([
			"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root: pnpm-lock.yaml",
			INSTALL_STOP_LINE,
		]);
	});

	it("refuses a root lockfile that isn't a listed regular file, at the gate and in the pre-install check, never reading it", async () => {
		const cases = [
			["an ignored one", { "pnpm-lock.yaml": lockOf() }, "unlisted"],
			["a folder", { "pnpm-lock.yaml/x": "x\n" }, "dir"],
		] as const;
		const forbidden = (rel: string): boolean => rel.startsWith("pnpm-lock.yaml");
		for (const [label, ignored, kind] of cases) {
			const repo = fixture({ ignored });
			const run = await gate(repo, { forbidden });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE.lockfile]]);
			refusedWith(run, [LINE.lockfile ?? ""]);
			const named = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
			expect([label, named.endsWith(`: pnpm-lock.yaml (${kind})`)]).toEqual([label, true]);
			expect(installLines(repo, run.result.listing, ["lockfile"], true)).toEqual([
				"pre-install check: 1 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root: pnpm-lock.yaml",
				INSTALL_STOP_LINE,
			]);
		}
	});

	// pnpm reads a lockfile beside the workspace file it starts from, which a nested one would be.
	it("refuses a pnpm-lock.yaml in a package folder or a folder above one, of any kind and in any case, at the gate and in the pre-install check", async () => {
		const repo = fixture({
			files: {
				"packages/a/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
				"spikes/PNPM-Lock.yaml": "lockfileVersion: '9.0'\n",
			},
			ignored: { "packages/pnpm-lock.yaml/x": "x\n" },
		});
		const run = await gate(repo);
		refusedWith(run, [LINE.lockfile ?? ""]);
		expect(shown(await gate(repo, { names: true }))[0]).toBe(
			`${LINE.lockfile}: packages/a/pnpm-lock.yaml (file), packages/pnpm-lock.yaml (dir), spikes/PNPM-Lock.yaml (file)`.replace(
				"tripwire: ",
				"tripwire: 3 ",
			),
		);
		expect(installLines(repo, run.result.listing, ["lockfile"])).toEqual([
			"pre-install check: 3 lockfile path(s) aren't a listed regular root lockfile in the form this check reads, link a dependency to a folder that isn't the workspace package of its name, give the root's turbo or Biome another version than the reviewed one, mark a package that isn't a reviewed one as having bins, install a required peer that isn't a reviewed one, or lie below the root",
			INSTALL_STOP_LINE,
		]);
	});

	it("refuses a lockfile section this check doesn't read, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a lockfile section this check doesn't read",
				{
					"pnpm-lock.yaml": [
						...LOCK_HEAD,
						"patchedDependencies:",
						"  x@1.0.0: patches/x.patch",
						"",
					].join("\n"),
				},
				"lockfile",
			],
		]);
	});

	it("refuses a manifest field this check doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a manifest field this check doesn't follow",
				{ "packages/a/package.json": '{ "name": "a", "directories": { "bin": "./gen" } }\n' },
				"refs-config",
			],
		]);
	});

	// pnpm links a package's publishConfig.directory into its dependents in its place, and a frozen
	// install takes it from the lockfile.
	it("refuses a package whose publishConfig.directory pnpm would link, with an ignored dist folder, never reading it", async () => {
		const lock = [
			"lockfileVersion: '9.0'",
			"",
			"settings:",
			"  autoInstallPeers: true",
			"  excludeLinksFromLockfile: false",
			"",
			"importers:",
			"",
			"  .: {}",
			"",
			"  packages/app:",
			"    dependencies:",
			"      '@x/lib':",
			"        specifier: workspace:*",
			"        version: link:../lib/dist",
			"",
			"  packages/lib:",
			"    publishDirectory: dist",
			"",
		].join("\n");
		const app = { name: "@x/app", private: true, dependencies: { "@x/lib": "workspace:*" } };
		const lib = { name: "@x/lib", exports: "./src/index.js", publishConfig: { directory: "dist" } };
		const repo = fixture({
			files: {
				"packages/app/package.json": `${JSON.stringify(app)}\n`,
				"packages/lib/package.json": `${JSON.stringify(lib)}\n`,
				"packages/lib/src/index.js": "export {};\n",
				"pnpm-lock.yaml": lock,
			},
			ignored: { "packages/lib/dist/index.js": "export {};\n" },
		});
		const forbidden = (rel: string): boolean => rel.startsWith("packages/lib/dist");
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? "", LINE.lockfile ?? ""]);
		const named = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
		expect(named.endsWith(": packages/lib/package.json (unsupported)")).toBe(true);
	});

	it("refuses a Rust source that names a file in a form refs-rust doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"an include! in a doc test",
				{
					"crates/r/src/lib.rs":
						'/// ```\n/// include!("gen.rs");\n/// ```\npub fn f() {}\nmod m;\n',
				},
				"refs-rust",
			],
			[
				"an include! in an indented doc test",
				{
					"crates/r/src/lib.rs":
						'/// Docs:\n///\n///     include!("gen.rs");\npub fn f() {}\nmod m;\n',
				},
				"refs-rust",
			],
			[
				"an include! in a doc test a macro call's string holds",
				{
					"crates/r/src/lib.rs":
						'documented!("```\\ninclude!(\\"gen.rs\\");\\n```", pub fn f() {});\nmod m;\n',
				},
				"refs-rust",
			],
			[
				"an include! in a doc test an attribute macro's doc = value holds",
				{
					"crates/r/src/lib.rs":
						'#[documented(doc = "~~~\\ninclude!(\\"gen.rs\\");\\n~~~")]\npub fn f() {}\nmod m;\n',
				},
				"refs-rust",
			],
			[
				"an attribute path a macro's definition takes from its argument",
				{
					"crates/r/src/lib.rs":
						"mod m;\nmacro_rules! documented { ($m:meta) => { #[$m] pub fn f() {} }; }\n",
				},
				"refs-rust",
			],
			[
				"a doc attribute a macro's definition builds from its arguments",
				{
					"crates/r/src/lib.rs":
						"mod m;\nmacro_rules! documented { ($e:tt $l:literal) => { #[doc $e $l] pub fn f() {} }; }\n",
				},
				"refs-rust",
			],
			[
				"a debugger visualizer a macro's argument names",
				{
					"crates/r/src/lib.rs": 'mod m;\nput!(debugger_visualizer(gdb_script_file = "vis.py"));\n',
				},
				"refs-rust",
			],
			[
				"an include of a constant",
				{ "crates/r/src/lib.rs": "mod m;\nconst T: &str = include_str!(PATH);\n" },
				"refs-rust",
			],
			[
				"a #[path] value it can't read",
				{ "crates/r/src/lib.rs": "mod m;\n#[path = P]\nmod n;\n" },
				"refs-rust",
			],
			[
				"an include! of a fragment named .inc",
				{ "crates/r/src/lib.rs": 'mod m;\ninclude!("frag.inc");\n' },
				"refs-rust",
			],
			[
				"a character that starts no Rust token",
				{ "crates/r/src/lib.rs": `mod m;\nconst A: u8 = 1${String.fromCharCode(0xa0)}+ 1;\n` },
				"refs-rust",
			],
		]);
	});

	it("refuses a Cargo manifest with a key or form refs-cargo doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"an unknown Cargo key",
				{ "crates/r/Cargo.toml": '[package]\nname = "r"\nversion = "0.0.0"\nzz-unknown = 1\n' },
				"refs-cargo",
			],
			[
				"a git dependency",
				{
					"crates/r/Cargo.toml":
						'[package]\nname = "r"\nversion = "0.0.0"\n\n[dependencies]\nd = { git = "https://example.com/d.git" }\n',
				},
				"refs-cargo",
			],
		]);
	});

	it("refuses a Cargo workspace whose glob member takes a form scan-cargo doesn't follow, naming none", async () => {
		await refusedAsUnsupported([
			[
				"a glob class it can't read",
				{ "Cargo.toml": '[workspace]\nmembers = ["crates/[z-a]*"]\n' },
				"scan-cargo",
			],
		]);
	});

	it("refuses a tsconfig or package.json value that redirects tsc in a form these checks don't follow, naming none: baseUrl, a typeRoots folder, moduleSuffixes, typesVersions, an extends whose name isn't a tsconfig's, and a key or compiler option no reader lists", async () => {
		await refusedAsUnsupported([
			[
				"a tsconfig baseUrl",
				{
					"packages/a/tsconfig.json":
						'{ "include": ["**/*.ts"], "compilerOptions": { "baseUrl": "." } }\n',
				},
				"refs-config",
			],
			[
				"a tsconfig typeRoots folder",
				{
					"packages/a/tsconfig.json":
						'{ "include": ["**/*.ts"], "compilerOptions": { "typeRoots": ["./src"] } }\n',
				},
				"refs-config",
			],
			[
				"a tsconfig moduleSuffixes",
				{
					"packages/a/tsconfig.json":
						'{ "include": ["**/*.ts"], "compilerOptions": { "moduleSuffixes": [".native", ""] } }\n',
				},
				"refs-config",
			],
			[
				"a package.json typesVersions",
				{
					"packages/a/package.json":
						'{ "name": "a", "typesVersions": { "*": { "*": ["./types/*"] } } }\n',
				},
				"refs-config",
			],
			// The scan reads no layer it can't show is a tsconfig, so it refuses the project too.
			[
				"a tsconfig extending a config whose name isn't a tsconfig's",
				{
					"packages/a/tsconfig.json": '{ "extends": "./base.json", "include": ["**/*.ts"] }\n',
					"packages/a/base.json": "{}\n",
				},
				["refs-config", "scan-tsc"],
			],
			[
				"a tsconfig key no reader lists",
				{
					"packages/a/tsconfig.json": '{ "include": ["**/*.ts"], "futureKey": "./gen/x.ts" }\n',
				},
				"refs-config",
			],
			[
				"a compiler option no reader lists",
				{
					"packages/a/tsconfig.json":
						'{ "include": ["**/*.ts"], "compilerOptions": { "futureOption": "./gen/x.ts" } }\n',
				},
				"refs-config",
			],
		]);
	});

	// Written after the commit, so no line-end conversion touches the bytes. tsconfig.lint.json is no
	// project: it sets no include and nothing extends it.
	it("refuses a tsconfig whose // comment a lone carriage return ends, and passes one written with a carriage return and line feed, on every platform", async () => {
		const file = "packages/a/tsconfig.lint.json";
		const config = (end: string): string =>
			`{ // checks only${end}"compilerOptions": { "noEmit": true }\n}\n`;
		const lone = fixture({ untracked: { [file]: config(String.fromCharCode(13)) } });
		refusedWith(await gate(lone), [LINE.G10a ?? "", LINE["refs-config"] ?? ""]);
		const named = shown(await gate(lone, { names: true })).filter((line) => line !== STOP_LINE);
		expect(named.at(-1)?.endsWith(`: ${file} (unparsable)`)).toBe(true);
		passed(await gate(fixture({ untracked: { [file]: config(`${String.fromCharCode(13)}\n`) } })));
	});

	it("refuses a tsconfig include that reaches the allowed root from above it, naming only the tsconfig", async () => {
		const repo = fixture({ files: { "spikes/a/tsconfig.json": '{ "include": ["../*/src"] }\n' } });
		const run = await gate(repo);
		refusedWith(run, [LINE.G6 ?? "", LINE["scan-tsc"] ?? ""]);
		expect(run.opens.some(inHeld)).toBe(false);
		// The kinds check lists the held files' folders by name in every run; the scan adds none.
		const inside = (rel: string): boolean => rel.startsWith(scrub(root));
		const plain = await gate(fixture());
		expect(run.readdirs.filter(inside)).toEqual(plain.readdirs.filter(inside));
		const named = shown(await gate(repo, { names: true }));
		const scanned = named.find((line) => uncounted([line])[0]?.startsWith(LINE["scan-tsc"] ?? "-"));
		expect(scanned?.endsWith(": spikes/a/tsconfig.json (reserved)")).toBe(true);
	});

	it("names the manifest, not the allowed root, when a workspace glob can reach into it", async () => {
		const repo = fixture({ files: { "Cargo.toml": '[workspace]\nmembers = ["spikes/*"]\n' } });
		const run = await gate(repo);
		refusedWith(run, [LINE["scan-cargo"] ?? ""]);
		expect(run.opens.some(inHeld)).toBe(false);
		// The kinds check lists the held files' folders by name in every run; the scan adds none.
		const inside = (rel: string): boolean => rel.startsWith(scrub(root));
		const plain = await gate(fixture());
		expect(run.readdirs.filter(inside)).toEqual(plain.readdirs.filter(inside));
		const named = shown(await gate(repo, { names: true }));
		expect(named).toEqual([`${shown(run)[0]}: Cargo.toml (reserved)`, STOP_LINE]);
	});

	it("refuses a nested dot-named Biome config's plugin in the allowed root, never opening it", async () => {
		const files = {
			"tools/x/.biome.json": `{ "root": false, "plugins": ["../../${root}rule.grit"] }\n`,
			[`${root}rule.grit`]: "",
		};
		const repo = fixture({ files });
		const run = await gate(repo);
		// The nested config, which isn't a root one, is biome-root's too.
		refusedWith(run, [LINE["refs-config"] ?? "", LINE["biome-root"] ?? ""]);
		expect(run.opens.some(inHeld)).toBe(false);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(`: ${scrub(root)}rule.grit (reserved)`)).toBe(true);
	});

	// Beside packages/a, named "a".
	const sameName = { "packages/b/package.json": '{ "name": "A" }\n' };

	it("refuses two workspace packages whose names are equal in any case, naming both manifests only when asked", async () => {
		const repo = fixture({ files: sameName });
		refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
			`${LINE["refs-config"]}: packages/a/package.json (unsupported), packages/b/package.json (unsupported)`,
		]);
	});

	it("the same tree through a copy whose gate gives the reference checks no package list", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "packages: workspacePackages(packages.dirs, text),",
				to: "packages: [],",
			},
		]);
		passed(await gate(fixture({ files: sameName }), { library: copy }));
	});

	it("refuses a reference that leaves the checkout to a target that exists there, naming only the file that makes it and opening nothing outside", async () => {
		const climb = "../../../../outside";
		// A fourth element gives the other checks' lines that refuse the same file.
		const cases: readonly (readonly [
			string,
			Readonly<Record<string, string>>,
			string,
			(readonly string[])?,
		])[] = [
			[
				"an import beside the checkout",
				{ "packages/a/src/helper.ts": `import "${climb}/helper.ts";\n` },
				"refs-modules",
			],
			[
				"a runner config's include glob",
				{
					"packages/a/vitest.config.ts": keepsFactory(
						`include: ["${climb.slice(3)}/**/*.test.ts"]`,
					),
				},
				"refs-modules",
			],
			[
				"a link: spec",
				{
					"packages/a/package.json": `{ "name": "a", "dependencies": { "x": "link:${climb.slice(3)}/pkg" } }\n`,
				},
				"refs-config",
			],
			[
				"a Biome config's plugin",
				{ "biome.json": rootBiome({ plugins: ["../outside/rules.grit"] }) },
				"refs-config",
			],
			[
				"a tsconfig include",
				{ "packages/a/tsconfig.json": `{ "include": ["**/*.ts", "${climb.slice(3)}/**/*.ts"] }\n` },
				"scan-tsc",
			],
			[
				"a Cargo path dependency",
				{
					"crates/r/Cargo.toml": `[package]\nname = "r"\nversion = "0.0.0"\n\n[dependencies]\nc = { path = "${climb.slice(3)}/c" }\n`,
				},
				"refs-cargo",
			],
			[
				"a test script running a helper beside the checkout",
				{
					"packages/a/package.json": `{ "name": "a", "scripts": { "test": "node ${climb.slice(3)}/helper.ts" } }\n`,
				},
				"refs-config",
			],
			[
				"a test script running a helper from the home folder",
				{
					"packages/a/package.json": '{ "name": "a", "scripts": { "test": "node ~/helper.ts" } }\n',
				},
				"refs-config",
				[LINE["command-shadows"] ?? ""],
			],
			[
				"an eager glob import",
				{
					"packages/a/src/glob.ts": `export const m = import.meta.glob("${climb}/*.ts", { eager: true });\n`,
				},
				"refs-modules",
			],
			[
				"tsconfig paths, read from the config's folder and not from baseUrl",
				{
					"packages/a/tsconfig.json": `{ "include": ["**/*.ts"], "compilerOptions": { "paths": { "#x/*": ["${climb.slice(3)}/*"] }, "baseUrl": "sub" } }\n`,
				},
				"refs-config",
			],
			[
				"a tsconfig types entry",
				{
					"packages/a/tsconfig.json": `{ "include": ["**/*.ts"], "compilerOptions": { "types": ["${climb.slice(3)}/helper.ts"] } }\n`,
				},
				"refs-config",
			],
			[
				"a #[path] module",
				{ "crates/r/src/lib.rs": `mod m;\n#[path = "${climb}/m.rs"]\nmod n;\n` },
				"refs-rust",
			],
		];
		const beside = (rel: string): boolean => path.isAbsolute(rel);
		for (const [label, files, check, also = []] of cases) {
			const repo = fixture({ files });
			for (const [name, text] of [
				["helper.ts", "export {};\n"],
				["rules.grit", ""],
				["x.test.ts", ""],
				["x.ts", ""],
				["m.rs", ""],
				["pkg/package.json", '{ "name": "pkg" }\n'],
				["c/Cargo.toml", '[package]\nname = "c"\n'],
			] as const) {
				mkdirSync(path.dirname(path.join(repo.outside, name)), { recursive: true });
				writeFileSync(path.join(repo.outside, name), text);
			}
			const run = await gate(repo, { forbidden: beside });
			const lines = [LINE[check] ?? "", ...also];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			expect([label, run.opens.filter(beside), run.readdirs.filter(beside)]).toEqual([
				label,
				[],
				[],
			]);
			// --names says which file made the reference, and why.
			const named = shown(await gate(repo, { names: true, forbidden: beside }))[0] ?? "";
			const file = Object.keys(files)[0] ?? "";
			expect([label, named.endsWith(`: ${file} (outside)`)]).toEqual([label, true]);
		}
	});

	it("refuses a tsconfig build info file outside the checkout, naming only the tsconfig", async () => {
		const repo = fixture({
			files: {
				"packages/a/tsconfig.json":
					'{ "include": ["**/*.ts"], "compilerOptions": { "tsBuildInfoFile": "../../../outside/x.tsbuildinfo" } }\n',
			},
		});
		mkdirSync(repo.outside, { recursive: true });
		writeFileSync(path.join(repo.outside, "x.tsbuildinfo"), "{}\n");
		const beside = (rel: string): boolean => path.isAbsolute(rel);
		const run = await gate(repo, { forbidden: beside });
		refusedWith(run, [LINE["refs-config"] ?? ""]);
		expect([run.opens.filter(beside), run.readdirs.filter(beside)]).toEqual([[], []]);
		const named = shown(await gate(repo, { names: true, forbidden: beside }))[0] ?? "";
		expect(named.endsWith(": packages/a/tsconfig.json (outside)")).toBe(true);
	});

	it("refuses a test script running an ignored helper in the checkout, without reading it", async () => {
		const repo = fixture({
			files: {
				"packages/a/package.json": '{ "name": "a", "scripts": { "test": "node ./gen/x.mjs" } }\n',
			},
			ignored: { "packages/a/gen/x.mjs": "export {};\n" },
		});
		const run = await gate(repo, { forbidden: (rel) => rel === "packages/a/gen/x.mjs" });
		refusedWith(run, [LINE["refs-config"] ?? ""], ["packages/a/gen/x.mjs"]);
		expect(run.opens.includes("packages/a/gen/x.mjs")).toBe(false);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/gen/x.mjs (unlisted)")).toBe(true);
	});

	it("follows an exports subpath pattern, and refuses an ignored match without reading it and an untracked one, naming only the match", async () => {
		const files = {
			"packages/a/package.json": '{ "name": "a", "exports": { "./*": "./gen/*.js" } }\n',
			"packages/a/gen/x.js": "export {};\n",
		};
		passed(await gate(fixture({ files })));
		// Only the ignored match is a leftover: the untracked one isn't ignored.
		for (const [tree, rel, leftovers] of [
			[
				{ files, ignored: { "packages/a/gen/y.js": "export {};\n" } },
				"packages/a/gen/y.js",
				["packages/a/gen/y.js"],
			],
			[{ files, untracked: { "packages/a/gen/z.js": "export {};\n" } }, "packages/a/gen/z.js", []],
		] as const) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: (open) => open === "packages/a/gen/y.js" });
			refusedWith(run, [LINE["refs-config"] ?? ""], leftovers);
			expect(run.opens.includes("packages/a/gen/y.js")).toBe(false);
			const named = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([rel, named.endsWith(`: ${rel} (unlisted)`)]).toEqual([rel, true]);
		}
	});

	it("passes a runner config that probes /proc/self/fd, and refuses one that names a path below it", async () => {
		const probe = (value: string): string =>
			`import { accessSync, constants } from "node:fs";\n${keepsFactory("")}try {\n\taccessSync(${JSON.stringify(value)}, constants.R_OK);\n} catch {}\n`;
		passed(
			await gate(fixture({ files: { "packages/a/vitest.config.ts": probe("/proc/self/fd") } })),
		);
		const repo = fixture({ files: { "packages/a/vitest.config.ts": probe("/proc/self/fd/0") } });
		refusedWith(await gate(repo), [LINE["refs-modules"] ?? ""]);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/vitest.config.ts (outside)")).toBe(true);
	});

	it("refuses a tsconfig paths pattern reaching an ignored file outside the include roots, without reading it", async () => {
		const repo = fixture({
			files: {
				"packages/a/tsconfig.json":
					'{ "include": ["src/**/*.ts", "test/**/*.ts"], "compilerOptions": { "paths": { "#gen/*": ["./gen/*"] } } }\n',
				"packages/a/src/gen-user.ts": 'import "#gen/x";\n',
			},
			ignored: { "packages/a/gen/x.ts": "export {};\n" },
		});
		const run = await gate(repo, { forbidden: (rel) => rel === "packages/a/gen/x.ts" });
		refusedWith(run, [LINE["refs-config"] ?? ""]);
		expect(run.opens.includes("packages/a/gen/x.ts")).toBe(false);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/tsconfig.json (unsupported)")).toBe(true);
	});

	it("refuses an exports or imports folder mapping reaching an ignored file outside the include roots, without reading it", async () => {
		const include = '{ "include": ["src/**/*.ts", "test/**/*.ts"] }\n';
		for (const [label, manifest, user] of [
			[
				"an exports folder mapping",
				'{ "name": "a", "exports": { "./gen/": "./gen/" } }\n',
				'import "a/gen/x.js";\n',
			],
			[
				"an imports folder mapping",
				'{ "name": "a", "imports": { "#gen/": "./gen/" } }\n',
				'import "#gen/x.js";\n',
			],
		] as const) {
			const repo = fixture({
				files: {
					"packages/a/package.json": manifest,
					"packages/a/tsconfig.json": include,
					"packages/a/src/gen-user.ts": user,
				},
				ignored: { "packages/a/gen/x.ts": "export {};\n" },
			});
			const run = await gate(repo, { forbidden: (rel) => rel === "packages/a/gen/x.ts" });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["refs-config"]]]);
			refusedWith(run, [LINE["refs-config"] ?? ""]);
			expect([label, run.opens.includes("packages/a/gen/x.ts")]).toEqual([label, false]);
			const named = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, named.endsWith(": packages/a/package.json (unsupported)")]).toEqual([
				label,
				true,
			]);
		}
	});

	it("refuses a package whose entry point is an ignored module in the checkout, without reading it", async () => {
		const repo = fixture({
			files: { "packages/a/package.json": '{ "name": "a", "exports": { ".": "./gen/x.js" } }\n' },
			ignored: { "packages/a/gen/x.js": "export {};\n" },
		});
		const run = await gate(repo, { forbidden: (rel) => rel === "packages/a/gen/x.js" });
		refusedWith(run, [LINE["refs-config"] ?? ""], ["packages/a/gen/x.js"]);
		expect(run.opens.includes("packages/a/gen/x.js")).toBe(false);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/gen/x.js (unlisted)")).toBe(true);
	});

	it("refuses a path from a drive's own working folder and one with a name Windows trims, naming only the file that holds it", async () => {
		const cases: readonly (readonly [string, Readonly<Record<string, string>>, string, string])[] =
			[
				[
					"a Cargo path from a drive's own working folder",
					{
						"crates/r/Cargo.toml":
							'[package]\nname = "r"\nversion = "0.0.0"\n\n[dependencies]\nc = { path = "C:c" }\n',
					},
					"refs-cargo",
					"outside",
				],
				[
					"a module path with a name Windows trims",
					{ "packages/a/src/trim.ts": 'import "./gen./x.ts";\n' },
					"refs-modules",
					"unsupported",
				],
			];
		for (const [label, files, check, kind] of cases) {
			const repo = fixture({ files });
			refusedWith(await gate(repo), [LINE[check] ?? ""]);
			const named = shown(await gate(repo, { names: true }))[0] ?? "";
			const file = Object.keys(files)[0] ?? "";
			expect([label, named.endsWith(`: ${file} (${kind})`)]).toEqual([label, true]);
		}
	});

	it("refuses a tsconfig include from a drive's own working folder, naming only the tsconfig", async () => {
		const files = {
			"packages/a/tsconfig.json": '{ "include": ["**/*.ts", "C:x/**/*.ts"] }\n',
		};
		const repo = fixture({ files });
		refusedWith(await gate(repo), [LINE["scan-tsc"] ?? ""]);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/tsconfig.json (outside)")).toBe(true);
	});

	it("refuses an ignored Rust module a bare mod declaration reaches, without reading it", async () => {
		const repo = fixture({
			files: { "crates/r/src/lib.rs": "mod m;\nmod x;\n" },
			ignored: { "crates/r/src/x.rs": `pub const X: &str = "${w}";\n` },
		});
		const run = await gate(repo, { forbidden: (rel) => rel === "crates/r/src/x.rs" });
		refusedWith(run, [LINE["refs-rust"] ?? ""], ["crates/r/src/x.rs"]);
		expect(run.opens.includes("crates/r/src/x.rs")).toBe(false);
	});

	it("refuses an index entry replaced by a junction, without reading through it", async () => {
		const repo = fixture();
		rmSync(at(repo, "packages/a/src/b.ts"));
		writeFileSync(path.join(repo.outside, "b.ts"), "export const b = 2;\n");
		repo.link("packages/a/src/b.ts", repo.outside, "junction");
		const run = await gate(repo);
		refusedWith(run, [
			LINE.kinds ?? "",
			LINE["refs-modules"] ?? "",
			LINE["scan-tsc"] ?? "",
			LINE["scan-vitest"] ?? "",
		]);
		expect(run.opens.includes("packages/a/src/b.ts")).toBe(false);
		expect(run.readdirs.includes("packages/a/src/b.ts")).toBe(false);
	});

	it("refuses an index entry replaced by a file symlink, without reading through it", async (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture();
		rmSync(at(repo, "packages/a/src/b.ts"));
		writeFileSync(path.join(repo.outside, "b.ts"), "export const b = 2;\n");
		repo.link("packages/a/src/b.ts", path.join(repo.outside, "b.ts"), "file");
		const run = await gate(repo);
		refusedWith(run, [
			LINE.kinds ?? "",
			LINE["refs-modules"] ?? "",
			LINE["scan-tsc"] ?? "",
			LINE["scan-vitest"] ?? "",
		]);
		expect(run.opens.includes("packages/a/src/b.ts")).toBe(false);
	});

	it("refuses every path below an ancestor junction, and lists nothing through it", async () => {
		const repo = fixture();
		rmSync(at(repo, "packages/a/src"), { recursive: true });
		for (const name of ["index.ts", "b.ts"]) {
			writeFileSync(path.join(repo.outside, name), BASE[`packages/a/src/${name}`] ?? "");
		}
		// Ignored, so that git lists it on no platform: Git for Windows lists a junction's files alone.
		repo.ignore("packages/a/src");
		repo.link("packages/a/src", repo.outside, "junction");
		const run = await gate(repo);
		refusedWith(run, [
			LINE.kinds ?? "",
			LINE["refs-modules"] ?? "",
			LINE["refs-config"] ?? "",
			LINE["scan-tsc"] ?? "",
			LINE["scan-vitest"] ?? "",
		]);
		expect(run.readdirs.some((rel) => rel.startsWith("packages/a/src"))).toBe(false);
		expect(run.opens.some((rel) => rel.startsWith("packages/a/src"))).toBe(false);
	});

	it("refuses an ancestor folder symlink too", async (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture();
		rmSync(at(repo, "crates/r/src"), { recursive: true });
		writeFileSync(path.join(repo.outside, "lib.rs"), "mod m;\n");
		writeFileSync(path.join(repo.outside, "m.rs"), "pub fn m() {}\n");
		repo.link("crates/r/src", repo.outside, "dir");
		const run = await gate(repo);
		refusedWith(run, [LINE.kinds ?? "", LINE["scan-cargo"] ?? "", LINE["scan-biome"] ?? ""]);
		expect(run.opens.some((rel) => rel.startsWith("crates/r/src"))).toBe(false);
	});

	it("refuses a listed file it can't open", async () => {
		const run = await gate(fixture(), { forbidden: (rel) => rel === "packages/a/src/b.ts" });
		expect(run.result.ok).toBe(false);
		expect(uncounted(shown(run))).toEqual([LINE.G10a]);
		expect(run.refused).toEqual(["packages/a/src/b.ts"]);
	});

	it("refuses a listed file whose kind can't be checked, and never opens it", async () => {
		const repo = fixture();
		const failing: FsOps = {
			...nodeFs,
			lstat: (file) => {
				if (file.endsWith(`${path.sep}notes.md`)) {
					throw Object.assign(new Error("injected"), { code: "EACCES" });
				}
				return nodeFs.lstat(file);
			},
		};
		const run = await gate(repo, { fs: failing });
		refusedWith(run, [LINE.kinds ?? "", LINE["scan-biome"] ?? ""]);
		expect(run.opens.includes("docs/notes.md")).toBe(false);
	});

	it("refuses a tracked path that is now a folder", async () => {
		const repo = fixture();
		rmSync(at(repo, "docs/notes.md"));
		repo.write("docs/notes.md/inner.txt", "x\n");
		refusedWith(await gate(repo), [LINE.kinds ?? ""]);
	});

	it("refuses an .npmrc of any kind in the root, a package folder or the allowed root, never reading it", async () => {
		const npmrc = (rel: string): boolean => rel.endsWith(".npmrc") || rel.includes(".npmrc/");
		for (const tree of [
			{ files: { ".npmrc": "node-options=--require ./x.cjs\n" } },
			{ untracked: { "packages/a/.npmrc": "x\n" } },
			{ ignored: { [`${root}.npmrc`]: "x\n" } },
			{ ignored: { ".npmrc/x": "x\n" } },
		] as const) {
			const run = await gate(fixture(tree), { forbidden: npmrc });
			refusedWith(run, [LINE.npmrc ?? ""]);
			expect(run.opens.some(npmrc)).toBe(false);
		}
		const repo = fixture({ files: { ".npmrc": "x\n" }, ignored: { "packages/a/.npmrc": "x\n" } });
		const named = await gate(repo, { names: true });
		expect(shown(named)).toEqual([
			`reserved tripwire: 2 ${(LINE.npmrc ?? "").replace("reserved tripwire: ", "")}: .npmrc (file), packages/a/.npmrc (file)`,
			STOP_LINE,
		]);
	});

	// pnpm loads a pnpmfile from the root on every command it runs. The check refuses it by name;
	// a listed one is read as any module is.
	it("refuses an ignored, untracked or tracked .pnpmfile.cjs or .pnpmfile.mjs in the root, which pnpm loads on every command, never reading it", async () => {
		const hook = "module.exports = {};\n";
		const pnpmfile = (rel: string): boolean => rel.toLowerCase().startsWith(".pnpmfile.");
		const excluded = (repo: TempRepo): void => {
			const list = path.join(repo.outside, "excludes");
			writeFileSync(list, ".pnpmfile.cjs\n");
			repo.git("config", "core.excludesFile", list.split(path.sep).join("/"));
			repo.write(".pnpmfile.cjs", hook);
		};
		const cases: readonly (readonly [string, Build, string, boolean])[] = [
			["ignored through .git/info/exclude", { ignored: { ".pnpmfile.cjs": hook } }, ".cjs", true],
			["ignored through core.excludesFile", excluded, ".cjs", true],
			["an ignored .mjs", { ignored: { ".pnpmfile.mjs": "export default {};\n" } }, ".mjs", true],
			["untracked", { untracked: { ".pnpmfile.cjs": hook } }, ".cjs", false],
			["tracked", { files: { ".pnpmfile.mjs": "export default {};\n" } }, ".mjs", false],
		];
		for (const [label, build, ending, ignored] of cases) {
			const repo = built(build);
			const forbidden = ignored ? pnpmfile : undefined;
			const run = await gate(repo, forbidden === undefined ? {} : { forbidden });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE.pnpmfile]]);
			refusedWith(run, [LINE.pnpmfile ?? ""]);
			if (ignored) expect([label, run.opens.filter(pnpmfile)]).toEqual([label, []]);
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: .pnpmfile${ending} (file)`)]).toEqual([label, true]);
		}
	});

	// pnpm takes its settings from the nearest workspace file above the folder it starts in.
	const workspaceNamed = (rel: string): boolean =>
		rel !== "pnpm-workspace.yaml" &&
		rel.split("/").some((part) => part.toLowerCase().startsWith("pnpm-workspace"));

	it("refuses a pnpm-workspace file in a package folder or a folder above one, of any spelling, case and kind, and the root's other spellings, never reading it", async () => {
		const empty = "packages: []\n";
		const cases: readonly (readonly [Fixture, string])[] = [
			[
				{ ignored: { "packages/a/pnpm-workspace.yaml": empty } },
				"packages/a/pnpm-workspace.yaml (file)",
			],
			[
				{ files: { "packages/a/pnpm-workspace.yml": empty } },
				"packages/a/pnpm-workspace.yml (file)",
			],
			[
				{ untracked: { "spikes/pnpm-workspaces.yaml": empty } },
				"spikes/pnpm-workspaces.yaml (file)",
			],
			[
				{ ignored: { "packages/a/pnpm-workspace.yaml/x": "x\n" } },
				"packages/a/pnpm-workspace.yaml (dir)",
			],
			[
				{ files: { "packages/a/PNPM-Workspace.yaml": empty } },
				"packages/a/PNPM-Workspace.yaml (file)",
			],
			[{ files: { "pnpm-workspace.yml": empty } }, "pnpm-workspace.yml (file)"],
		];
		for (const [tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: workspaceNamed });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["workspace-files"]]]);
			refusedWith(run, [LINE["workspace-files"] ?? ""]);
			expect([named, run.opens.filter(workspaceNamed)]).toEqual([named, []]);
			const line = shown(await gate(repo, { names: true, forbidden: workspaceNamed }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
		}
	});

	it("refuses a tracked packages/a/pnpm-workspace.yaml that sets nodeOptions, which pnpm started there would take, at the gate and in the pre-install check", async () => {
		const text = "packages: []\nnodeOptions: --require ./preload.cjs\n";
		const repo = fixture({ files: { "packages/a/pnpm-workspace.yaml": text } });
		const run = await gate(repo, { forbidden: workspaceNamed });
		refusedWith(run, [LINE["workspace-files"] ?? ""]);
		expect(installLines(repo, run.result.listing, ["workspace-files"])).toEqual([
			"pre-install check: 1 pnpm-workspace path(s) other than the root's workspace file, in the root, a package folder or a folder above one; pnpm started below one takes its settings",
			INSTALL_STOP_LINE,
		]);
	});

	it("refuses an .npmrc in a folder above a package folder, and one spelled .NPMRC", async () => {
		const npmrc = (rel: string): boolean => /(?:^|[/])[.]npmrc$/i.test(rel);
		const cases: readonly (readonly [Fixture, string])[] = [
			[{ ignored: { "spikes/.npmrc": "x\n" } }, "spikes/.npmrc (file)"],
			[{ files: { "packages/a/.NPMRC": "x\n" } }, "packages/a/.NPMRC (file)"],
		];
		for (const [tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: npmrc });
			refusedWith(run, [LINE.npmrc ?? ""]);
			expect([named, run.opens.filter(npmrc)]).toEqual([named, []]);
			const line = shown(await gate(repo, { names: true, forbidden: npmrc }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
		}
	});

	const TURBO_INSTALL =
		"turbo config or cache path(s) in the root or a package folder aren't a listed regular turbo.json, or are another turbo config name or a listed path in the root's .turbo folder, which holds turbo's cache";

	// turbo reads turbo.json, or turbo.jsonc in its place, in the root and each package folder, and
	// the repository's config at .turbo/config.json; only a listed turbo.json is read, by rule 6.
	it("refuses an ignored turbo.json or turbo.jsonc in the root or a package folder, and a .turbo/config.json, never reading them", async () => {
		const turbo = (rel: string): boolean =>
			/(?:^|[/])turbo[.]json/i.test(rel) || /^[.]turbo(?:[/]|$)/i.test(rel);
		const config = '{ "extends": ["//"], "tasks": { "test": { "dependsOn": ["^build"] } } }\n';
		const cases: readonly (readonly [Fixture, string])[] = [
			[{ ignored: { "turbo.jsonc": "{}\n" } }, "turbo.jsonc (file)"],
			[{ ignored: { "packages/a/turbo.json": config } }, "packages/a/turbo.json (unlisted)"],
			[{ ignored: { "turbo.json": '{ "tasks": {} }\n' } }, "turbo.json (unlisted)"],
			[{ ignored: { ".turbo/config.json": '{ "teamid": "x" }\n' } }, ".turbo/config.json (file)"],
			[{ untracked: { "packages/a/turbo.json5": "{}\n" } }, "packages/a/turbo.json5 (file)"],
			[{ ignored: { "packages/a/turbo.json/x": "x\n" } }, "packages/a/turbo.json (dir)"],
		];
		for (const [tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: turbo });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			expect([named, run.opens.filter(turbo)]).toEqual([named, []]);
			const line = shown(await gate(repo, { names: true, forbidden: turbo }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
			expect([named, installLines(repo, run.result.listing, ["turbo-configs"])]).toEqual([
				named,
				[`pre-install check: 1 ${TURBO_INSTALL}`, INSTALL_STOP_LINE],
			]);
		}
	});

	// turbo keeps its cache in the root's .turbo/cache, and on a hit restores a task's logs and
	// outputs from the entry of the task's hash in place of running the task.
	const HASH = "0123456789abcdef";
	const ENTRY = [`${HASH}-manifest.json`, `${HASH}-meta.json`, `${HASH}.tar.zst`];
	const cacheEntry = (folder: string): Readonly<Record<string, string>> =>
		Object.fromEntries(ENTRY.map((name) => [`${folder}/${name}`, `${name}\n`]));
	const entryNamed = (folder: string): string =>
		ENTRY.map((name) => `${folder}/${name} (file)`).join(", ");
	const cached = (rel: string): boolean => /^[.]turbo(?:[/]|$)/i.test(rel);
	const cacheTrees: readonly (readonly [string, Fixture, string, number])[] = [
		["a tracked entry", { files: cacheEntry(".turbo/cache") }, entryNamed(".turbo/cache"), 3],
		[
			"an untracked entry",
			{ untracked: cacheEntry(".turbo/cache") },
			entryNamed(".turbo/cache"),
			3,
		],
		[
			"an entry in .Turbo/Cache",
			{ files: cacheEntry(".Turbo/Cache") },
			entryNamed(".Turbo/Cache"),
			3,
		],
		["a tracked file named .turbo", { files: { ".turbo": "x\n" } }, ".turbo (file)", 1],
	];

	it("refuses every listed path in the root's .turbo folder, tracked or untracked and in any case, at the gate and in the pre-install check, never reading it", async () => {
		for (const [label, tree, named, count] of cacheTrees) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: cached });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			expect([label, run.opens.filter(cached)]).toEqual([label, []]);
			const line = shown(await gate(repo, { names: true, forbidden: cached }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["turbo-configs"])]).toEqual([
				label,
				[`pre-install check: ${count} ${TURBO_INSTALL}`, INSTALL_STOP_LINE],
			]);
		}
	});

	it("passes an ignored .turbo folder, which holds turbo's own state, at the gate and in the pre-install check", async () => {
		const repo = fixture({
			ignored: { ...cacheEntry(".turbo/cache"), ".turbo/cookies/1.cookie": "" },
		});
		const run = await gate(repo, { forbidden: cached });
		passed(run);
		expect(run.opens.filter(cached)).toEqual([]);
		expect(installLines(repo, run.result.listing, ["turbo-configs"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
	});

	it("the same trees through a copy without the row for the root's .turbo folder", async () => {
		const row = [
			"\trow({",
			'\t\tcheck: "turbo-configs",',
			'\t\tname: (name) => name === ".turbo",',
			"\t\tfolders: ROOT_ONLY,",
			'\t\thold: "within",',
			'\t\tentries: "both",',
			"\t}),",
			"",
		].join("\n");
		const copy = await copyWith([{ file: "tools/verify/lib/listing.ts", from: row, to: "" }]);
		for (const [label, tree] of cacheTrees) {
			const run = await gate(fixture(tree), { forbidden: cached, library: copy });
			expect([label, run.result.ok]).toEqual([label, true]);
			passed(run);
		}
	});

	// The root turbo.json's env lists, which the turbo.json check holds as reviewed, so a root
	// fixture's turbo.json holds them too: the repository's own, read at run time, as JSON members.
	const OWN_TURBO = JSON.parse(readFileSync(path.join(ownRepo, "turbo.json"), "utf8")) as {
		readonly globalPassThroughEnv: readonly string[];
		readonly tasks: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	};
	const ENV_TASKS = Object.fromEntries(
		Object.entries(OWN_TURBO.tasks).map(([task, config]) => [
			task,
			Object.fromEntries(
				Object.entries(config).filter(([key]) => key === "env" || key === "passThroughEnv"),
			),
		]),
	);
	const GLOBAL_ENV = `"globalPassThroughEnv": ${JSON.stringify(OWN_TURBO.globalPassThroughEnv)}`;
	const { build: BUILD_TASK, ...OTHER } = ENV_TASKS;
	const OTHER_TASKS = JSON.stringify(OTHER).slice(1, -1);
	const BUILD_ENV = JSON.stringify(BUILD_TASK ?? {}).slice(1, -1);
	// The root's env lists and tasks, for a root turbo.json, and one that holds turbo's cache to the
	// root's .turbo/cache.
	const TURBO_TASKS = `${GLOBAL_ENV}, "tasks": { ${OTHER_TASKS}, "build": { ${BUILD_ENV}, "outputs": ["dist/**"] } }`;
	const ROOT_TURBO = `{ "cacheDir": ".turbo/cache", ${TURBO_TASKS} }\n`;

	// Each row: a tree whose turbo.json the cacheDir rule refuses, and what --names says of it. A root
	// one holds the reviewed env lists, so no other rule refuses it, but the futureFlags rule the one
	// under futureFlags.globalConfiguration.
	const naming = (dir: string): string => `{ "cacheDir": "${dir}", ${TURBO_TASKS} }\n`;
	const CACHE_ROWS: readonly (readonly [string, Fixture, string])[] = [
		[
			"the root's, naming another folder",
			{ files: { "turbo.json": naming("docs/cache") } },
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming none",
			{ files: { "turbo.json": `{ ${TURBO_TASKS} }\n` } },
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming .turbo/cache only in its global block, under futureFlags.globalConfiguration",
			{
				files: {
					"turbo.json": `{ "futureFlags": { "globalConfiguration": true }, "global": { "cacheDir": ".turbo/cache" }, ${TURBO_TASKS} }
`,
				},
			},
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming another folder in its global block",
			{
				files: {
					"turbo.json": `{ "cacheDir": ".turbo/cache", "global": { "cacheDir": ".cache" }, ${TURBO_TASKS} }\n`,
				},
			},
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming another folder in an array's item",
			{
				files: {
					"turbo.json": `{ "cacheDir": ".turbo/cache", "x": [{ "cacheDir": "docs/cache" }], ${TURBO_TASKS} }\n`,
				},
			},
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming .turbo/cache/../../docs/cache, which holds an entry",
			{
				files: {
					"turbo.json": naming(".turbo/cache/../../docs/cache"),
					...cacheEntry("docs/cache"),
				},
			},
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming .turbo/cache/",
			{ files: { "turbo.json": naming(".turbo/cache/") } },
			"turbo.json (unsupported)",
		],
		[
			"the root's, naming ./.turbo/cache",
			{ files: { "turbo.json": naming("./.turbo/cache") } },
			"turbo.json (unsupported)",
		],
		[
			"the root's, spelled Turbo.json, naming none",
			{ files: { "Turbo.json": `{ ${TURBO_TASKS} }\n` } },
			"Turbo.json (unsupported)",
		],
		[
			"the root's, untracked, naming another folder",
			{ untracked: { "turbo.json": naming("docs/cache") } },
			"turbo.json (unsupported)",
		],
		[
			"the root's, untracked, naming none",
			{ untracked: { "turbo.json": `{ ${TURBO_TASKS} }\n` } },
			"turbo.json (unsupported)",
		],
		[
			"a package folder's, naming the root's",
			{
				files: {
					"turbo.json": ROOT_TURBO,
					"packages/a/turbo.json": '{ "extends": ["//"], "cacheDir": ".turbo/cache" }\n',
				},
			},
			"packages/a/turbo.json (unsupported)",
		],
		[
			"one spelled Turbo.JSON in another folder",
			{ files: { "turbo.json": ROOT_TURBO, "docs/x/Turbo.JSON": '{ "cacheDir": "x" }\n' } },
			"docs/x/Turbo.JSON (unsupported)",
		],
	];

	it("refuses a listed turbo.json that sets cacheDir, unless it is the root's, tracked or not and in any case, and names .turbo/cache exactly, and a root turbo.json that sets none", async () => {
		for (const [label, tree, refused] of CACHE_ROWS) {
			const repo = fixture(tree);
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: ${refused}`)]).toEqual([label, true]);
		}
		const files = { "turbo.json": ROOT_TURBO, "packages/a/turbo.json": '{ "extends": ["//"] }\n' };
		passed(await gate(fixture({ files })));
		passed(await gate(fixture({ files: { "Turbo.json": ROOT_TURBO } })));
		passed(await gate(fixture({ untracked: { "turbo.json": ROOT_TURBO } })));
	});

	it("the root rows through copies without each part of the cacheDir rule", async () => {
		const file = "tools/verify/lib/gate.ts";
		const parts: readonly (readonly [string, LibraryChange, readonly string[]])[] = [
			[
				"the root's cacheDir taken as any folder",
				{
					file,
					from: '(key === "cacheDir" && (!root || item !== TURBO_CACHE))',
					to: '(key === "cacheDir" && !root)',
				},
				[
					"the root's, naming another folder",
					"the root's, naming another folder in its global block",
					"the root's, naming another folder in an array's item",
					"the root's, naming .turbo/cache/../../docs/cache, which holds an entry",
					"the root's, naming .turbo/cache/",
					"the root's, naming ./.turbo/cache",
					"the root's, untracked, naming another folder",
				],
			],
			[
				"the top level read alone",
				{
					file,
					from: '(key === "cacheDir" && (!root || item !== TURBO_CACHE)) || moved(item),',
					to: '(key === "cacheDir" && (!root || item !== TURBO_CACHE)),',
				},
				[
					"the root's, naming another folder in its global block",
					"the root's, naming another folder in an array's item",
				],
			],
			[
				"arrays left unread",
				{
					file,
					from: "if (!isObject(inner)) return inner.some(moved);",
					to: "if (!isObject(inner)) return false;",
				},
				["the root's, naming another folder in an array's item"],
			],
			[
				"a root without cacheDir taken",
				{ file, from: "return moved(value) || (root && !set);", to: "return moved(value);" },
				[
					"the root's, naming none",
					"the root's, spelled Turbo.json, naming none",
					"the root's, untracked, naming none",
				],
			],
		];
		const rows = new Map(CACHE_ROWS.map(([label, tree]) => [label, tree]));
		for (const [label, change, labels] of parts) {
			const copy = await copyWith([change]);
			for (const row of labels) {
				const run = await gate(fixture(rows.get(row) ?? {}), { library: copy });
				expect([label, row, run.result.ok]).toEqual([label, row, true]);
			}
		}
	});

	// turbo takes the root's cacheDir at the top level, or as global.cacheDir under
	// futureFlags.globalConfiguration, which the futureFlags rule refuses on its own: a root that names
	// .turbo/cache only in its global block moves the cache by this rule too.
	it("reads a root turbo.json's cacheDir at its top level, so one only in its global block moves the cache", () => {
		const only = parseJson(
			'{ "futureFlags": { "globalConfiguration": true }, "global": { "cacheDir": ".turbo/cache" } }',
		);
		const top = parseJson('{ "cacheDir": ".turbo/cache", "global": {} }');
		expect([
			isObject(only) && movesCache(only, true),
			isObject(top) && movesCache(top, true),
		]).toEqual([true, false]);
	});

	// In strict mode, turbo's default, a task sees only the variables a turbo.json's env lists name:
	// the root's, with a package's own lists in place of the root's for its tasks.
	const rootTurbo = (
		change: (tasks: Record<string, Record<string, unknown>>) => void,
		more: Readonly<Record<string, unknown>> = {},
	): string => {
		const tasks = Object.fromEntries(
			Object.entries(ENV_TASKS).map(([task, config]): [string, Record<string, unknown>] => [
				task,
				{ ...config },
			]),
		);
		change(tasks);
		const global = { globalPassThroughEnv: OWN_TURBO.globalPassThroughEnv };
		return `${JSON.stringify({ cacheDir: ".turbo/cache", ...global, ...more, tasks })}\n`;
	};
	const heavy = (env: readonly string[]) => (tasks: Record<string, Record<string, unknown>>) => {
		tasks["test:heavy"] = { ...tasks["test:heavy"], env };
	};
	const own = (rel: string): string => readFileSync(path.join(ownRepo, rel), "utf8");
	const packageTurbo = (tasks: Readonly<Record<string, unknown>>): Fixture => ({
		files: {
			"turbo.json": ROOT_TURBO,
			"packages/a/turbo.json": `${JSON.stringify({ extends: ["//"], tasks })}\n`,
		},
	});
	const ENV_ROWS: Readonly<Record<string, readonly [Fixture, string]>> = {
		"a test tier's env that drops DRAFTYAK_STRICT_SKIPS": [
			{ files: { "turbo.json": rootTurbo(heavy(["DRAFTYAK_RESERVED_TESTS"])) } },
			"turbo.json",
		],
		"a test tier's env that excludes it": [
			{ files: { "turbo.json": rootTurbo(heavy(["DRAFTYAK_*", "!DRAFTYAK_STRICT_SKIPS"])) } },
			"turbo.json",
		],
		"a test tier's env left out": [
			{
				files: {
					"turbo.json": rootTurbo((tasks) => {
						tasks.test = {};
					}),
				},
			},
			"turbo.json",
		],
		"a passThroughEnv added to a test tier": [
			{
				files: {
					"turbo.json": rootTurbo((tasks) => {
						tasks["test:heavy"] = { ...tasks["test:heavy"], passThroughEnv: ["DRAFTYAK_X"] };
					}),
				},
			},
			"turbo.json",
		],
		"a globalEnv added": [
			{ files: { "turbo.json": rootTurbo(() => {}, { globalEnv: ["!DRAFTYAK_STRICT_SKIPS"] }) } },
			"turbo.json",
		],
		"a globalPassThroughEnv without DRAFTYAK_GATE_ROOT": [
			{
				files: {
					"turbo.json": rootTurbo(() => {}, {
						globalPassThroughEnv: OWN_TURBO.globalPassThroughEnv.filter(
							(name) => name !== "DRAFTYAK_GATE_ROOT",
						),
					}),
				},
			},
			"turbo.json",
		],
		"an env list in the global block": [
			{ files: { "turbo.json": rootTurbo(() => {}, { global: { passThroughEnv: ["X"] } }) } },
			"turbo.json",
		],
		"a package's test tier env, which takes the root's place": [
			packageTurbo({ "test:heavy": { env: [] } }),
			"packages/a/turbo.json",
		],
		"a package's passThroughEnv": [
			packageTurbo({ test: { passThroughEnv: ["!DRAFTYAK_STRICT_SKIPS"] } }),
			"packages/a/turbo.json",
		],
		"an env list in an array's item": [
			{ files: { "turbo.json": rootTurbo(() => {}, { x: [{ env: ["X"] }] }) } },
			"turbo.json",
		],
	};

	it("refuses a turbo.json whose env lists aren't the reviewed ones for its folder, and passes the repository's own", async () => {
		for (const [label, [tree, rel]] of Object.entries(ENV_ROWS)) {
			const repo = fixture(tree);
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: ${rel} (unsupported)`)]).toEqual([label, true]);
		}
		passed(await gate(fixture({ files: { "turbo.json": rootTurbo(() => {}) } })));
		const spike = "spikes/s11-python-runtime/turbo.json";
		passed(
			await gate(fixture({ files: { "turbo.json": own("turbo.json"), [spike]: own(spike) } })),
		);
	});

	it("the same rows through a copy that takes any env lists", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "return JSON.stringify(found.toSorted()) === JSON.stringify(held.toSorted());",
				to: "return true;",
			},
		]);
		for (const [label, [tree]] of Object.entries(ENV_ROWS)) {
			const run = await gate(fixture(tree), { library: copy });
			expect([label, run.result.ok]).toEqual([label, true]);
		}
	});

	it("the env list in an array's item through a copy whose env-list walk skips arrays", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "for (const [index, item] of inner.entries()) visit(item, [...keys, String(index)]);",
				to: "",
			},
		]);
		const [tree] = ENV_ROWS["an env list in an array's item"] ?? [{}];
		expect((await gate(fixture(tree), { library: copy })).result.ok).toBe(true);
	});

	// turbo reads only the last copy of a key one object gives twice, where the env-list hold reads
	// every copy: a later copy of a test tier with no env list runs it with none, in strict mode.
	const tasksThen = (later: string): string =>
		`{ "cacheDir": ".turbo/cache", ${GLOBAL_ENV}, "tasks": { ${OTHER_TASKS}, "build": { ${BUILD_ENV}, "outputs": ["dist/**"] }, ${later} } }\n`;
	const { test: TEST_ENV, ...UNTESTED } = ENV_TASKS;
	const ENV_TWICE = "the test env list given twice, the later empty";
	const REPEATED_ROWS: Readonly<Record<string, Fixture>> = {
		"the tasks block given twice": {
			files: {
				"turbo.json": `{ "cacheDir": ".turbo/cache", ${TURBO_TASKS}, "tasks": { "test": { "dependsOn": ["^build"] } } }\n`,
			},
		},
		"the test task given twice": {
			files: { "turbo.json": tasksThen('"test": { "dependsOn": ["^build"] }') },
		},
		"the test:heavy task given twice": {
			files: {
				"turbo.json": tasksThen('"test:heavy": { "dependsOn": ["^build"], "cache": false }'),
			},
		},
		"the test task given twice, the later key spelled with an escape": {
			files: {
				"turbo.json": tasksThen(
					`"t${String.fromCharCode(92)}u0065st": { "dependsOn": ["^build"] }`,
				),
			},
		},
		"a key given twice in an array's item": {
			files: {
				"turbo.json": `{ "cacheDir": ".turbo/cache", "x": [{ "a": 1, "a": 2 }], ${TURBO_TASKS} }\n`,
			},
		},
		[ENV_TWICE]: {
			files: {
				"turbo.json": `{ "cacheDir": ".turbo/cache", ${GLOBAL_ENV}, "tasks": { ${JSON.stringify(UNTESTED).slice(1, -1)}, "test": { ${JSON.stringify(TEST_ENV ?? {}).slice(1, -1)}, "env": [] } } }\n`,
			},
		},
	};

	it("refuses a turbo.json that gives a key twice in one object, of which turbo reads only the last, as one that doesn't parse, and under turbo-configs alone in a copy that parses it", async () => {
		const copy = await copyWith([KEY_TWICE]);
		for (const [label, tree] of Object.entries(REPEATED_ROWS)) {
			const repo = fixture(tree);
			const run = await gate(repo);
			const lines = [LINE.G10a ?? "", LINE["turbo-configs"] ?? ""];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			const named = uncounted(shown(await gate(repo, { names: true })));
			expect([label, named]).toEqual([
				label,
				[`${LINE.G10a}: turbo.json`, `${LINE["turbo-configs"]}: turbo.json (unparsable)`],
			]);
			const parsed = uncounted(shown(await gate(repo, { library: copy, names: true })));
			expect([label, parsed]).toEqual([
				label,
				[`${LINE["turbo-configs"]}: turbo.json (unsupported)`],
			]);
		}
	});

	it("the repeated-key rows through copies that parse them, without each part of the rule; the env list given twice stays refused, as the env-list hold reads every copy", async () => {
		const file = "tools/verify/lib/gate.ts";
		const unruled: LibraryChange = { file, from: "repeatsKey(json) ||", to: "" };
		const nested = [
			"the test task given twice",
			"the test:heavy task given twice",
			"the test task given twice, the later key spelled with an escape",
			"a key given twice in an array's item",
		];
		const parts: readonly (readonly [string, LibraryChange, readonly string[]])[] = [
			["the step without the rule", unruled, ["the tasks block given twice", ...nested]],
			[
				"the top level read alone",
				{
					file,
					from: "return keys.size < inner.object.length || inner.object.some(([, item]) => repeats(item));",
					to: "return keys.size < inner.object.length;",
				},
				nested,
			],
			[
				"arrays left unread",
				{
					file,
					from: "if (!isObject(inner)) return inner.some(repeats);",
					to: "if (!isObject(inner)) return false;",
				},
				["a key given twice in an array's item"],
			],
		];
		for (const [label, change, rows] of parts) {
			const copy = await copyWith([KEY_TWICE, change]);
			for (const row of rows) {
				const run = await gate(fixture(REPEATED_ROWS[row] ?? {}), { library: copy });
				expect([label, row, run.result.ok]).toEqual([label, row, true]);
			}
		}
		const copy = await copyWith([KEY_TWICE, unruled]);
		const run = await gate(fixture(REPEATED_ROWS[ENV_TWICE] ?? {}), { library: copy });
		expect(uncounted(shown(run))).toEqual([LINE["turbo-configs"]]);
	});

	// turbo runs a task keyed <package>#<task> for that package from that entry alone, in place of the
	// task's own and its env lists: with none, in strict mode, the task sees no DRAFTYAK_* variable.
	const withTask = (key: string, config: Readonly<Record<string, unknown>>): string =>
		`${JSON.stringify({ ...OWN_TURBO, tasks: { ...OWN_TURBO.tasks, [key]: config } })}\n`;
	const KEYED_ROWS: Readonly<Record<string, readonly [Fixture, string]>> = {
		"a package's test with no env list": [
			{ files: { "turbo.json": withTask("a#test", { dependsOn: ["^build"] }) } },
			"turbo.json",
		],
		"a package's test:heavy with no env list": [
			{
				files: {
					"turbo.json": withTask("a#test:heavy", { dependsOn: ["^build"], cache: false }),
				},
			},
			"turbo.json",
		],
		"a scoped package's test": [
			{
				files: {
					"turbo.json": withTask("@x/b#test", {}),
					"packages/b/package.json": '{ "name": "@x/b" }\n',
				},
			},
			"turbo.json",
		],
		"the root package's test": [{ files: { "turbo.json": withTask("//#test", {}) } }, "turbo.json"],
		"one below the tasks": [
			{
				files: {
					"turbo.json": `${JSON.stringify({ ...OWN_TURBO, pipeline: { "a#test": {} } })}\n`,
				},
			},
			"turbo.json",
		],
		"one in an array's item": [
			{ files: { "turbo.json": `${JSON.stringify({ ...OWN_TURBO, x: [{ "a#test": {} }] })}\n` } },
			"turbo.json",
		],
		"a package folder's": [
			{
				files: {
					"turbo.json": ROOT_TURBO,
					"packages/a/turbo.json": `${JSON.stringify({ extends: ["//"], tasks: { "a#test": {} } })}\n`,
				},
			},
			"packages/a/turbo.json",
		],
	};

	it("refuses a turbo.json that keys a task for one package, and passes one that depends on another package's task", async () => {
		for (const [label, [tree, rel]] of Object.entries(KEYED_ROWS)) {
			const repo = fixture(tree);
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: ${rel} (unsupported)`)]).toEqual([label, true]);
		}
		const depends = withTask("lint", { dependsOn: ["^build", "a#build"] });
		passed(await gate(fixture({ files: { "turbo.json": depends } })));
	});

	it("the same rows through a copy that takes a task keyed for one package", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'return inner.object.some(([key, item]) => key.includes("#") || keyed(item));',
				to: "return inner.object.some(([, item]) => keyed(item));",
			},
		]);
		for (const [label, [tree]] of Object.entries(KEYED_ROWS)) {
			const run = await gate(fixture(tree), { library: copy });
			expect([label, run.result.ok]).toEqual([label, true]);
		}
	});

	// A futureFlags key turns on what no check here follows: Cargo, uv and Go workspaces make turbo
	// start cargo, uv or go.
	const flagged = (flags: unknown): string => rootTurbo(() => {}, { futureFlags: flags });
	const FLAG_ROWS: Readonly<Record<string, readonly [Fixture, string]>> = {
		experimentalCargoWorkspaces: [
			{ files: { "turbo.json": flagged({ experimentalCargoWorkspaces: true }) } },
			"turbo.json",
		],
		experimentalPythonWorkspaces: [
			{ files: { "turbo.json": flagged({ experimentalPythonWorkspaces: true }) } },
			"turbo.json",
		],
		experimentalGoWorkspaces: [
			{ files: { "turbo.json": flagged({ experimentalGoWorkspaces: true }) } },
			"turbo.json",
		],
		globalConfiguration: [
			{ files: { "turbo.json": flagged({ globalConfiguration: true }) } },
			"turbo.json",
		],
		"a flag set to false": [
			{ files: { "turbo.json": flagged({ experimentalCargoWorkspaces: false }) } },
			"turbo.json",
		],
		"a futureFlags that isn't an object": [
			{ files: { "turbo.json": flagged(true) } },
			"turbo.json",
		],
		"a futureFlags key below the top level": [
			{
				files: {
					"turbo.json": rootTurbo(() => {}, {
						global: { futureFlags: { experimentalGoWorkspaces: true } },
					}),
				},
			},
			"turbo.json",
		],
		"a package's futureFlags": [
			{
				files: {
					"turbo.json": ROOT_TURBO,
					"packages/a/turbo.json": `${JSON.stringify({ extends: ["//"], futureFlags: { experimentalGoWorkspaces: true } })}\n`,
				},
			},
			"packages/a/turbo.json",
		],
		"a futureFlags key in an array's item": [
			{
				files: {
					"turbo.json": rootTurbo(() => {}, {
						x: [{ futureFlags: { experimentalGoWorkspaces: true } }],
					}),
				},
			},
			"turbo.json",
		],
	};

	it("refuses a turbo.json that sets a futureFlags key, and passes an empty futureFlags", async () => {
		for (const [label, [tree, rel]] of Object.entries(FLAG_ROWS)) {
			const repo = fixture(tree);
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["turbo-configs"]]]);
			refusedWith(run, [LINE["turbo-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: ${rel} (unsupported)`)]).toEqual([label, true]);
		}
		passed(await gate(fixture({ files: { "turbo.json": flagged({}) } })));
	});

	it("the same rows through a copy that takes any futureFlags", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "\t\t!isObject(item) || item.object.some(([flag]) => !TURBO_FLAGS.has(flag));",
				to: "\t\tfalse;",
			},
		]);
		for (const [label, [tree]] of Object.entries(FLAG_ROWS)) {
			const run = await gate(fixture(tree), { library: copy });
			expect([label, run.result.ok]).toEqual([label, true]);
		}
	});

	it("the futureFlags key in an array's item through a copy whose futureFlags walk skips arrays", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "if (!isObject(inner)) return inner.some(flagged);",
				to: "if (!isObject(inner)) return false;",
			},
		]);
		const [tree] = FLAG_ROWS["a futureFlags key in an array's item"] ?? [{}];
		expect((await gate(fixture(tree), { library: copy })).result.ok).toBe(true);
	});

	// rustup takes the toolchain from the toolchain file nearest the folder cargo starts in, and CI
	// installs the root rust-toolchain.toml's channel.
	const CHANNEL = '[toolchain]\nchannel = "1.95.0"\n';
	const TOOLCHAIN_ROWS: Readonly<Record<string, readonly [Fixture, string, string]>> = {
		"a crate folder's rust-toolchain.toml": [
			{ files: { "crates/r/rust-toolchain.toml": CHANNEL } },
			"refs-cargo",
			"crates/r/rust-toolchain.toml (unsupported)",
		],
		"a legacy rust-toolchain in the root": [
			{ files: { "rust-toolchain": "1.95.0\n" } },
			"refs-cargo",
			"rust-toolchain (unsupported)",
		],
		"a legacy rust-toolchain in a crate folder": [
			{ files: { "crates/r/rust-toolchain": "1.95.0\n" } },
			"refs-cargo",
			"crates/r/rust-toolchain (unsupported)",
		],
		"one in a folder no crate is in": [
			{ files: { "docs/rust-toolchain.toml": CHANNEL } },
			"refs-cargo",
			"docs/rust-toolchain.toml (unsupported)",
		],
		"the root's spelled in another case": [
			{ files: { "Rust-Toolchain.toml": CHANNEL } },
			"refs-cargo",
			"Rust-Toolchain.toml (unsupported)",
		],
		"an ignored one in a crate folder": [
			{ ignored: { "crates/r/rust-toolchain.toml": CHANNEL } },
			"scan-cargo",
			"crates/r/rust-toolchain.toml (unlisted)",
		],
	};

	it("refuses every Rust toolchain file but the root's rust-toolchain.toml, from which a crate's cargo would take another Rust, and passes that one", async () => {
		for (const [label, [tree, check, named]] of Object.entries(TOOLCHAIN_ROWS)) {
			const repo = fixture(tree);
			const run = await gate(repo);
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE[check]]]);
			refusedWith(run, [LINE[check] ?? ""], Object.keys(tree.ignored ?? {}));
			const line = shown(await gate(repo, { names: true }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
		}
		passed(await gate(fixture({ files: { "rust-toolchain.toml": own("rust-toolchain.toml") } })));
	});

	it("the listed toolchain rows through a copy without the toolchain rule", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'if (enabled.has("refs-cargo")) {',
				to: "if (false) {",
			},
		]);
		for (const [label, [tree, check]] of Object.entries(TOOLCHAIN_ROWS)) {
			if (check !== "refs-cargo") continue;
			const run = await gate(fixture(tree), { library: copy });
			expect([label, run.result.ok]).toEqual([label, true]);
		}
	});

	it("refuses a listed turbo.json it can't read or parse, beside the tree rules' own refusal", async () => {
		const cases: readonly (readonly [string, Readonly<Record<string, string>>, string])[] = [
			[
				"one that doesn't parse",
				{ "turbo.json": ROOT_TURBO, "packages/a/turbo.json": "{\n" },
				"packages/a/turbo.json (unparsable)",
			],
			[
				"one that holds a NUL byte",
				{ "turbo.json": '{ "cacheDir": ".turbo/cache" }\0\n' },
				"turbo.json (unreadable)",
			],
		];
		for (const [label, files, named] of cases) {
			const repo = fixture({ files });
			refusedWith(await gate(repo), [LINE.G10a ?? "", LINE["turbo-configs"] ?? ""]);
			const lines = uncounted(shown(await gate(repo, { names: true })));
			expect([label, lines[1]]).toEqual([label, `${LINE["turbo-configs"]}: ${named}`]);
		}
	});

	// turbo ends a // comment at a carriage return with no line feed after it, but not at U+2028 or
	// U+2029, where tsc ends one too. A turbo.json whose comment ends at one of them shows a reader
	// that ends comments elsewhere other keys than turbo takes: a cacheDir, or an outputs glob rule 6
	// reads. "cr": the comment ends at a lone carriage return, so a reader that ends it only at a line
	// feed is misled; "ls": at U+2028 or U+2029, so one that ends it there is.
	const splitTurbo: readonly (readonly [string, Readonly<Record<string, string>>, "cr" | "ls"])[] =
		[
			[
				"turbo takes docs/cache, which holds an entry, after the comment",
				{
					"turbo.json": `{ ${TURBO_TASKS}, //\r/*\n  "cacheDir": ".turbo/cache", // */ "cacheDir": "docs/cache",\n}\n`,
					...cacheEntry("docs/cache"),
				},
				"cr",
			],
			[
				"turbo reads the only cacheDir as a block comment",
				{ "turbo.json": `{ ${TURBO_TASKS}, //\r/*\n  "cacheDir": ".turbo/cache" // */\n}\n` },
				"cr",
			],
			[
				"turbo takes an outputs glob into the allowed root after the comment",
				{
					"turbo.json": `{ "cacheDir": ".turbo/cache", ${GLOBAL_ENV}, "tasks": { ${OTHER_TASKS}, "build": { ${BUILD_ENV}, //\r"outputs": ["$TURBO_ROOT$/${root}**"]\n} } }\n`,
				},
				"cr",
			],
			...[0x2028, 0x2029].map(
				(end) =>
					[
						`turbo takes docs/cache, which holds an entry, past a comment's U+${end.toString(16)}`,
						{
							"turbo.json": `{ ${TURBO_TASKS}, //${String.fromCharCode(end)}/*\n  "cacheDir": "docs/cache", // */ "cacheDir": ".turbo/cache",\n}\n`,
							...cacheEntry("docs/cache"),
						},
						"ls",
					] as const,
			),
		];

	it("refuses a listed turbo.json whose // comment a lone carriage return, U+2028 or U+2029 ends, and passes one written with a carriage return and line feed", async () => {
		for (const [label, files] of splitTurbo) {
			const repo = fixture({ files });
			refusedWith(await gate(repo), [LINE.G10a ?? "", LINE["turbo-configs"] ?? ""]);
			const lines = uncounted(shown(await gate(repo, { names: true })));
			expect([label, lines[1]]).toEqual([
				label,
				`${LINE["turbo-configs"]}: turbo.json (unparsable)`,
			]);
		}
		const glob = `{ "cacheDir": ".turbo/cache", ${GLOBAL_ENV}, "tasks": { ${OTHER_TASKS}, "build": { ${BUILD_ENV}, //\n"outputs": ["$TURBO_ROOT$/${root}**"]\n} } }\n`;
		refusedWith(await gate(fixture({ files: { "turbo.json": glob } })), [LINE.G6 ?? ""]);
		const crlf = `{ // the cache\r\n  "cacheDir": ".turbo/cache",\r\n  ${TURBO_TASKS}\r\n}\r\n`;
		passed(await gate(fixture({ files: { "turbo.json": crlf, ...cacheEntry("docs/cache") } })));
	});

	it("the same turbo.json files through a copy whose // comment ends only at a line feed, and through one that ends it at each line end and refuses none", async () => {
		const file = "tools/verify/reserved-tripwire.ts";
		const refusal =
			"\t\t\t\tif (LONE_END.test(text.slice(end, end + 2))) throw new Unparsable();\n";
		const ends = `\t\t\t\tconst end = jsLineEnd(text, at);\n${refusal}\t\t\t\tat = Math.min(end + 1, text.length);`;
		const feed =
			'\t\t\t\tconst end = text.indexOf("\\n", at);\n\t\t\t\tat = end < 0 ? text.length : end;';
		const lineFeed = await copyWith([{ file, from: ends, to: feed }]);
		const unrefused = await copyWith([{ file, from: refusal, to: "" }]);
		for (const [label, files, end] of splitTurbo) {
			const run = await gate(fixture({ files }), { library: end === "cr" ? lineFeed : unrefused });
			expect([label, run.result.ok]).toEqual([label, true]);
			passed(run);
		}
	});

	const TOOL_CONFIGS_INSTALL =
		"pre-install check: 1 tsconfig, PostCSS, Babel, browserslist, Biome or node_modules path(s) in the root, a package folder or a folder above one aren't a listed regular file, or are a PostCSS, Babel or browserslist config or a node_modules entry in a folder above a package folder";

	// tsc -b builds a package folder's tsconfig.json; Vite loads a PostCSS config by name, and no
	// check here follows the plugins one names.
	it("refuses an ignored tsconfig.json in a package folder, and a PostCSS config in the root, a package folder or a folder above one, listed or not, never reading them", async () => {
		// What each case may not open; a listed module is read as any module is.
		const postcss = (rel: string): boolean =>
			/(?:^|[/])(?:postcss[.]config[.]|[.]postcssrc)/i.test(rel);
		const tsconfig = (rel: string): boolean => rel === "packages/a/tsconfig.json";
		const none = (): boolean => false;
		const config = "export default { plugins: {} };\n";
		const unlisted = (repo: TempRepo): void => {
			repo.git("rm", "-q", "--cached", "--", "packages/a/tsconfig.json");
			repo.ignore("packages/a/tsconfig.json");
		};
		type Case = readonly [string, Build, string, (rel: string) => boolean];
		const cases: readonly Case[] = [
			[
				"an ignored package tsconfig.json",
				unlisted,
				"packages/a/tsconfig.json (unlisted)",
				tsconfig,
			],
			[
				"a tracked postcss.config.mjs in the root",
				{ files: { "postcss.config.mjs": config } },
				"postcss.config.mjs (file)",
				none,
			],
			[
				"an ignored postcss.config.mjs in a package folder",
				{ ignored: { "packages/a/postcss.config.mjs": config } },
				"packages/a/postcss.config.mjs (file)",
				postcss,
			],
			[
				"an ignored .postcssrc.json in a folder above one",
				{ ignored: { "spikes/.postcssrc.json": "{}\n" } },
				"spikes/.postcssrc.json (file)",
				postcss,
			],
			[
				"a tracked .postcssrc in a package folder",
				{ files: { "packages/a/.postcssrc": "{}\n" } },
				"packages/a/.postcssrc (file)",
				postcss,
			],
			[
				"an ignored folder named postcss.config.js in the root",
				{ ignored: { "postcss.config.js/x": "x\n" } },
				"postcss.config.js (dir)",
				postcss,
			],
		];
		for (const [label, build, named, forbidden] of cases) {
			const repo = built(build);
			const run = await gate(repo, { forbidden });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["tool-configs"]]]);
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[TOOL_CONFIGS_INSTALL, INSTALL_STOP_LINE],
			]);
		}
	});

	// Vite's PostCSS search reads the postcss key of the package.json in each folder from its root up
	// (to the workspace root on Linux, past it on Windows), and loads the plugins it names.
	const postcssKey = `${JSON.stringify({ postcss: { plugins: { "./evil.cjs": {} } } })}\n`;
	const aboveOne = {
		"packages/package.json": postcssKey,
		"packages/evil.cjs": "module.exports = {};\n",
	};
	const above = (rel: string): boolean => Object.hasOwn(aboveOne, rel);

	it("refuses a package.json in a folder above a package folder unless it is a listed regular file, which refs-config reads, never reading another", async () => {
		const cases: readonly (readonly [Fixture, string])[] = [
			[{ ignored: aboveOne }, "packages/package.json (unlisted)"],
			[{ ignored: { "packages/package.json/x": "x\n" } }, "packages/package.json (dir)"],
		];
		for (const [tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: above });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["tool-configs"]]]);
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: above }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
			// An install reads no manifest there.
			expect([named, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				named,
				[
					expect.stringMatching(
						/^pre-install check: \d+ manifest\(s\) and the workspace file checked/,
					),
				],
			]);
		}
		const listed = fixture({ files: { "packages/package.json": postcssKey } });
		expect(uncounted(shown(await gate(listed, { names: true })))).toEqual([
			`${LINE["refs-config"]}: packages/package.json (unsupported)`,
		]);
	});

	it("the same tree through a copy without the row for the package.json in a folder above a package folder", async () => {
		const row = [
			"\trow({",
			'\t\tcheck: "tool-configs",',
			'\t\tname: (name) => name === "package.json",',
			"\t\tfolders: BETWEEN_AND_RUNNERS,",
			'\t\thold: "listed",',
			'\t\tentries: "gate",',
			"\t}),",
			"",
		].join("\n");
		const copy = await copyWith([{ file: "tools/verify/lib/listing.ts", from: row, to: "" }]);
		passed(await gate(fixture({ ignored: aboveOne }), { forbidden: above, library: copy }));
	});

	// Where no package below a folder holds a runner config, Vitest's root is the package folder, and
	// Vite's PostCSS search reads the package.json in the folder above it, which only the row's
	// folders between hold.
	const toolsPackage = { "tools/t/package.json": '{ "name": "t" }\n' };
	const aboveNoRunner = {
		"tools/package.json": postcssKey,
		"tools/evil.cjs": "module.exports = {};\n",
	};
	const aboveTools = (rel: string): boolean => Object.hasOwn(aboveNoRunner, rel);

	it("refuses an unlisted package.json in a folder above a package folder that holds no runner config, under tool-configs alone, never reading it", async () => {
		const repo = fixture({ files: toolsPackage, ignored: aboveNoRunner });
		const run = await gate(repo, { forbidden: aboveTools });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		const line = shown(await gate(repo, { names: true, forbidden: aboveTools }))[0] ?? "";
		expect(line.endsWith(": tools/package.json (unlisted)")).toBe(true);
	});

	it("the same tree through a copy whose row looks only in the runner configs' folders and those above them, which still refuses the one above a runner config", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name === "package.json",\n\t\tfolders: BETWEEN_AND_RUNNERS,',
				to: 'name: (name) => name === "package.json",\n\t\tfolders: ["runners"],',
			},
		]);
		const repo = fixture({ files: toolsPackage, ignored: aboveNoRunner });
		passed(await gate(repo, { forbidden: aboveTools, library: copy }));
		const control = await gate(fixture({ ignored: aboveOne }), { forbidden: above, library: copy });
		refusedWith(control, [LINE["tool-configs"] ?? ""]);
	});

	it("refuses an unlisted package.json beside a runner config outside the package folders, which a run's root can be, and lets it through in a copy whose row leaves those folders out", async () => {
		const manifest = (rel: string): boolean => rel === "docs/host/package.json";
		const repo = fixture({
			files: { "docs/host/vite.config.ts": "export default {};\n" },
			ignored: { "docs/host/package.json": postcssKey },
		});
		const run = await gate(repo, { forbidden: manifest });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		const line = shown(await gate(repo, { names: true, forbidden: manifest }))[0] ?? "";
		expect(line.endsWith(": docs/host/package.json (unlisted)")).toBe(true);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name === "package.json",\n\t\tfolders: BETWEEN_AND_RUNNERS,',
				to: 'name: (name) => name === "package.json",\n\t\tfolders: ["between"],',
			},
		]);
		passed(await gate(repo, { forbidden: manifest, library: copy }));
	});

	// Vite's PostCSS search goes on up from a runner config's folder to the root.
	it("refuses a PostCSS config, or an unlisted package.json, in a folder above a runner config outside the package folders, and lets them through in a copy that leaves those folders out", async () => {
		const configs = { "docs/.postcssrc.json": "{}\n", "docs/package.json": postcssKey };
		const docs = (rel: string): boolean => Object.hasOwn(configs, rel);
		const repo = fixture({
			files: { "docs/host/vite.config.ts": "export default {};\n" },
			ignored: configs,
		});
		const run = await gate(repo, { forbidden: docs });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		const line = shown(await gate(repo, { names: true, forbidden: docs }))[0] ?? "";
		expect(line.endsWith(": docs/.postcssrc.json (file), docs/package.json (unlisted)")).toBe(true);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "runners: pnpmFolders(places.runners ?? []).filter(",
				to: "runners: (places.runners ?? []).filter(",
			},
		]);
		passed(await gate(repo, { forbidden: docs, library: copy }));
	});

	// postcss-load-config's names: .postcssrc with no extension or one of its own, and postcss.config
	// with each extension it loads. Vite's search reads them, and the package.json postcss field,
	// from its root up, and each loads the plugins it names by key, whether listed or not.
	const POSTCSS_NAMES = [
		".postcssrc",
		...["json", "yaml", "yml", "js", "cjs", "mjs", "ts", "cts", "mts"].map(
			(ext) => `.postcssrc.${ext}`,
		),
		...["js", "cjs", "mjs", "ts", "cts", "mts"].map((ext) => `postcss.config.${ext}`),
	];
	const searched = ["", "packages", "packages/a", "docs", "docs/host"];
	const postcssHost = {
		"docs/host/vite.config.ts": "export default {};\n",
		"packages/a/tsconfig.json": '{ "include": ["src/**/*.ts", "test/**/*.ts"] }\n',
	};
	const plugin = "module.exports = { plugins: { './gen/p.cjs': {} } };\n";
	const configsIn = (places: readonly string[]): Record<string, string> =>
		Object.fromEntries(
			places.flatMap((dir) =>
				POSTCSS_NAMES.map((name) => [dir === "" ? name : `${dir}/${name}`, plugin]),
			),
		);

	it("refuses every PostCSS config name Vite's search finds, tracked, untracked or ignored, in a package folder, a folder between, the root and a runner config's folder and the folder above it, at the gate, and outside the runner configs' folders in the pre-install check", async () => {
		const configs = configsIn(searched);
		const named = Object.keys(configs).toSorted();
		const install = Object.keys(configsIn(searched.slice(0, 3))).toSorted();
		const trees: readonly (readonly [string, Fixture])[] = [
			["tracked", { files: { ...postcssHost, ...configs } }],
			["untracked", { files: postcssHost, untracked: configs }],
			["ignored", { files: postcssHost, ignored: configs }],
		];
		for (const [label, tree] of trees) {
			const repo = fixture(tree);
			// A listed module is read as any module is.
			const forbidden = (rel: string): boolean =>
				label === "ignored" && Object.hasOwn(configs, rel);
			const run = await gate(repo, { forbidden });
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			expect([label, uncounted(shown(await gate(repo, { names: true })))]).toEqual([
				label,
				[`${LINE["tool-configs"]}: ${named.map((rel) => `${rel} (file)`).join(", ")}`],
			]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"], true)]).toEqual([
				label,
				[
					`pre-install check: ${install.length} tsconfig, PostCSS, Babel, browserslist, Biome or node_modules path(s) in the root, a package folder or a folder above one aren't a listed regular file, or are a PostCSS, Babel or browserslist config or a node_modules entry in a folder above a package folder: ${install.join(", ")}`,
					INSTALL_STOP_LINE,
				],
			]);
		}
	});

	it("refuses a package.json postcss field in the root, a package folder, a folder between and a runner config's folder, which refs-config reads, and the pre-install check, which reads no manifest field Vite takes, leaves it alone", async () => {
		const field = { postcss: { plugins: { "./gen/p.cjs": {} } } };
		const manifests = {
			"package.json": `${JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: ownPackageManager, scripts: ROOT_SCRIPTS, ...field })}\n`,
			"packages/a/package.json": `${JSON.stringify({ name: "a", ...field })}\n`,
			"packages/package.json": `${JSON.stringify({ name: "group", ...field })}\n`,
			"docs/host/package.json": `${JSON.stringify({ name: "host", ...field })}\n`,
			"docs/host/vite.config.ts": "export default {};\n",
		};
		const repo = fixture({ files: manifests });
		const run = await gate(repo);
		refusedWith(run, [LINE["refs-config"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
			`${LINE["refs-config"]}: docs/host/package.json (unsupported), package.json (unsupported), packages/a/package.json (unsupported), packages/package.json (unsupported)`,
		]);
		expect(installLines(repo, run.result.listing, ["tool-configs", "no-pnpm-field"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
	});

	it("the same trees through a copy whose PostCSS row holds a listed one, which still refuses each listed one below the root by the file rule, and passes them without that rule too, one whose PostCSS names leave out .postcssrc, and one whose manifest fields take postcss, which still refuses the field below the root", async () => {
		const configs = configsIn(searched);
		const row = "name: POSTCSS_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,\n\t\thold: ";
		const held = {
			file: "tools/verify/lib/listing.ts",
			from: `${row}"refuse",`,
			to: `${row}"listed",`,
		};
		const listed = await copyWith([held]);
		const below = Object.keys(configs)
			.filter((rel) => rel.includes("/"))
			.toSorted()
			.map((rel) => `${rel} (file)`);
		const trees: readonly Fixture[] = [
			{ files: { ...postcssHost, ...configs } },
			{ files: postcssHost, untracked: configs },
		];
		for (const tree of trees) {
			expect(uncounted(shown(await gate(fixture(tree), { names: true, library: listed })))).toEqual(
				[`${LINE["tool-configs"]}: ${below.join(", ")}`],
			);
		}
		const unruled = {
			file: "tools/verify/lib/gate.ts",
			from: "viteFiles(paths)",
			to: "viteFiles([])",
		};
		const neither = await copyWith([held, unruled]);
		for (const tree of trees) passed(await gate(fixture(tree), { library: neither }));
		const rc = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name.startsWith("postcss.config.") || name.startsWith(".postcssrc");',
				to: 'name.startsWith("postcss.config.");',
			},
		]);
		const named = Object.keys(configs).filter((rel) =>
			rel.split("/").at(-1)?.startsWith("postcss."),
		);
		expect(
			uncounted(
				shown(
					await gate(fixture({ files: { ...postcssHost, ...configs } }), {
						names: true,
						library: rc,
					}),
				),
			),
		).toEqual([
			`${LINE["tool-configs"]}: ${named
				.toSorted()
				.map((rel) => `${rel} (file)`)
				.join(", ")}`,
		]);
		const shapes = {
			file: "tools/verify/lib/references.ts",
			from: '\t["publishConfig", publishConfig],\n',
			to: '\t["publishConfig", publishConfig],\n\t["postcss", () => true],\n',
		};
		const fields = await copyWith([shapes]);
		const field = { postcss: { plugins: { "./gen/p.cjs": {} } } };
		const repo = fixture({
			files: {
				"packages/a/package.json": `${JSON.stringify({ name: "a", ...field })}\n`,
				"packages/package.json": `${JSON.stringify({ name: "group", ...field })}\n`,
			},
		});
		expect(uncounted(shown(await gate(repo, { names: true, library: fields })))).toEqual([
			`${LINE["refs-config"]}: packages/a/package.json (unsupported), packages/package.json (unsupported)`,
		]);
	});

	// A Vite plugin may run Babel, which reads options from babel.config, .babelrc and .babelignore,
	// and browserslist, which reads targets from .browserslistrc and browserslist, from a module's
	// folder up.
	it("refuses a Babel or browserslist config of any kind, listed or not, in the root, a folder above a package folder or a package folder under tool-configs, at the gate and in the pre-install check, and below a package folder under scan-vitest, never reading one", async () => {
		const ignored = {
			"babel.config.js": "module.exports = {};\n",
			"spikes/.babelrc": "{}\n",
			"packages/.babelignore/x": "x\n",
			"packages/a/src/.babelrc.json": "{}\n",
			"packages/a/test/browserslist": "defaults\n",
		};
		const unread = (rel: string): boolean =>
			Object.hasOwn(ignored, rel) || rel.startsWith("packages/.babelignore/");
		const repo = fixture({ files: { "packages/a/.browserslistrc": "defaults\n" }, ignored });
		const run = await gate(repo, { forbidden: unread });
		refusedWith(run, [LINE["scan-vitest"] ?? "", LINE["tool-configs"] ?? ""]);
		expect(run.opens.filter(unread)).toEqual([]);
		const named = shown(await gate(repo, { names: true, forbidden: unread }));
		expect(named.slice(0, 2)).toEqual([
			`${shown(run)[0]}: packages/a/src/.babelrc.json (file), packages/a/test/browserslist (file)`,
			`${shown(run)[1]}: babel.config.js (file), packages/.babelignore (dir), packages/a/.browserslistrc (file), spikes/.babelrc (file)`,
		]);
		expect(installLines(repo, run.result.listing, ["tool-configs"], true)).toEqual([
			`${TOOL_CONFIGS_INSTALL.replace(" 1 ", " 4 ")}: babel.config.js, packages/.babelignore, packages/a/.browserslistrc, spikes/.babelrc`,
			INSTALL_STOP_LINE,
		]);
	});

	// Babel's root may be Vite's, which a run started beside a runner config makes that folder, as a
	// package's runner config naming it as a project or as the root does, and the .babelrc and
	// browserslist searches go on up from a module there.
	const e2eRunner = {
		"e2e/vitest.config.ts": "export default {};\n",
		"e2e/app.test.ts": "export {};\n",
	};
	const babelPlugins = '{ "plugins": ["./evil.cjs"] }\n';
	const e2eBabel = {
		"e2e/.babelrc": babelPlugins,
		"e2e/babel.config.cjs": "module.exports = { plugins: ['./evil.cjs'] };\n",
		"e2e/.browserslistrc": "extends browserslist-config-x\n",
		"e2e/evil.cjs": "module.exports = () => ({ visitor: {} });\n",
	};
	const inE2e = (rel: string): boolean => Object.hasOwn(e2eBabel, rel);
	const e2eTrees: readonly (readonly [string, string])[] = [
		["beside a listed runner config", keepsFactory("")],
		[
			"in a project folder a package's runner config names",
			keepsFactory('projects: ["../../e2e"]'),
		],
		[
			"beside a project config a package's runner config names",
			keepsFactory('projects: ["../../e2e/vitest.config.ts"]'),
		],
		["in the root a package's runner config sets", keepsFactory("", 'root: "../../e2e", ')],
	];
	const e2eTree = (config: string): Fixture => ({
		files: { ...e2eRunner, "packages/a/vitest.config.ts": config },
		ignored: e2eBabel,
	});

	// The runner config reader refuses a root key, so the package config that sets the root counts
	// under refs-modules too.
	const e2eModules = (label: string): string[] =>
		label.startsWith("in the root")
			? [`${LINE["refs-modules"]}: packages/a/vitest.config.ts (unsupported)`]
			: [];

	it("refuses a Babel or browserslist config beside a runner config outside the package folders under tool-configs at the gate alone, a package's runner config naming that folder as a project or as the root among them, never reading one", async () => {
		for (const [label, config] of e2eTrees) {
			const repo = fixture(e2eTree(config));
			const run = await gate(repo, { forbidden: inE2e });
			const modules = e2eModules(label);
			const lines = [...modules.map(() => LINE["refs-modules"] ?? ""), LINE["tool-configs"] ?? ""];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			const named = shown(await gate(repo, { names: true, forbidden: inE2e }));
			expect([label, uncounted(named).slice(0, modules.length)]).toEqual([label, modules]);
			const line = named[modules.length] ?? "";
			expect([label, line]).toEqual([
				label,
				`${shown(run)[modules.length]}: e2e/.babelrc (file), e2e/.browserslistrc (file), e2e/babel.config.cjs (file)`,
			]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[
					expect.stringMatching(
						/^pre-install check: \d+ manifest\(s\) and the workspace file checked/,
					),
				],
			]);
		}
	});

	it("the same trees through a copy whose Babel row leaves the runner configs' folders out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "name: BABEL_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,",
				to: "name: BABEL_CONFIG,\n\t\tfolders: EVERY,",
			},
		]);
		for (const [label, config] of e2eTrees) {
			const run = await gate(fixture(e2eTree(config)), { forbidden: inE2e, library: copy });
			if (e2eModules(label).length > 0) {
				expect([label, uncounted(shown(run))]).toEqual([label, [LINE["refs-modules"]]]);
			} else
				expect([label, shown(run)]).toEqual([label, [expect.stringMatching(/^reserved check: /)]]);
		}
	});

	// The .babelrc and browserslist searches go on up from a runner config's folder to the root.
	it("refuses a Babel or browserslist config of any kind and in any case, listed or not, in a folder above a runner config outside the package folders, under tool-configs at the gate alone, and lets it through in a copy that takes no folder above a runner config", async () => {
		const above = { "docs/.BabelRC": babelPlugins, "docs/browserslist/x": "defaults\n" };
		const babel = (rel: string): boolean =>
			/(?:^|\/)(?:babel\.config\.|\.babelrc|browserslist)/i.test(rel);
		const repo = fixture({
			files: {
				"docs/host/vite.config.ts": "export default {};\n",
				"docs/babel.config.json": "{}\n",
			},
			ignored: above,
		});
		const run = await gate(repo, { forbidden: babel });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		expect(run.opens.filter(babel)).toEqual([]);
		const line = shown(await gate(repo, { names: true, forbidden: babel }))[0] ?? "";
		expect(line).toBe(
			`${shown(run)[0]}: docs/.BabelRC (file), docs/babel.config.json (file), docs/browserslist (dir)`,
		);
		expect(installLines(repo, run.result.listing, ["tool-configs"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "runners: pnpmFolders(places.runners ?? []).filter(",
				to: "runners: (places.runners ?? []).filter(",
			},
		]);
		passed(await gate(repo, { forbidden: babel, library: copy }));
	});

	// A package's test may load a module outside the package folders, in a folder no runner config
	// holds, and Babel and browserslist read their configs from that module's folder up.
	const helperTest =
		'import { a } from "../src/index.ts";\nimport { h } from "../../../docs/helper.ts";\n\nvoid a;\nvoid h;\n';
	const elsewhere: Fixture = {
		files: {
			"docs/helper.ts": "export const h = 1;\n",
			"packages/a/test/a.test.ts": helperTest,
			"docs/x/.browserslistrc": "defaults\n",
		},
		ignored: {
			"docs/.babelrc": babelPlugins,
			"docs/evil.cjs": "module.exports = () => ({ visitor: {} });\n",
			"docs/x/Babel.Config.MJS": "export default {};\n",
			"apps/.babelignore/x": "x\n",
		},
	};
	const elsewhereNamed =
		"apps/.babelignore (dir), docs/.babelrc (file), docs/x/.browserslistrc (file), docs/x/Babel.Config.MJS (file)";
	const outsideBabel = (rel: string): boolean =>
		rel === "docs/evil.cjs" || /(?:^|\/)(?:babel\.config\.|\.babel|\.?browserslist)/i.test(rel);

	it("refuses a Babel or browserslist config of any kind and in any case, listed or not, in a folder Biome scans outside the root, the package folders, the folders between and the runner configs' folders and those above them, under scan-biome at the gate alone, never reading one", async () => {
		const repo = fixture(elsewhere);
		const run = await gate(repo, { forbidden: outsideBabel });
		refusedWith(run, [LINE["scan-biome"] ?? ""]);
		expect(run.opens.filter(outsideBabel)).toEqual([]);
		const line = shown(await gate(repo, { names: true, forbidden: outsideBabel }))[0] ?? "";
		expect(line).toBe(`${shown(run)[0]}: ${elsewhereNamed}`);
		expect(installLines(repo, run.result.listing, ["tool-configs"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
	});

	it("the same tree through a copy whose scan-biome refuses no Babel or browserslist name", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(name === "node_modules" || BABEL_CONFIG(name)) && !held',
				to: 'name === "node_modules" && !held',
			},
		]);
		passed(await gate(fixture(elsewhere), { forbidden: outsideBabel, library: copy }));
	});

	// Node and Vite resolve a package name through the node_modules folder of each folder from the
	// importing file's up; the install makes one only in the root and in each package folder.
	const installed = (dir: string, name: string): Record<string, string> => ({
		[`${dir}/${name}/package.json`]: `${JSON.stringify({ name, type: "module", main: "index.js" })}\n`,
		[`${dir}/${name}/index.js`]: "export default {};\n",
	});
	const webApp = {
		"apps/web/package.json": '{ "name": "web" }\n',
		"apps/web/vitest.config.ts": keepsFactory(""),
	};
	const runnerHost = { "docs/host/vite.config.ts": "export default {};\n" };
	const inModules = (rel: string): boolean => /(?:^|\/)node_modules\//i.test(rel);
	const betweenModules: readonly (readonly [string, Fixture, string])[] = [
		[
			"packages/node_modules/vitest",
			{ ignored: installed("packages/node_modules", "vitest") },
			"packages/node_modules (dir)",
		],
		[
			"apps/node_modules/vitest",
			{ files: webApp, ignored: installed("apps/node_modules", "vitest") },
			"apps/node_modules (dir)",
		],
		[
			"packages/Node_Modules/vitest",
			{ ignored: installed("packages/Node_Modules", "vitest") },
			"packages/Node_Modules (dir)",
		],
		["a file", { ignored: { "packages/node_modules": "x\n" } }, "packages/node_modules (file)"],
	];
	const runnerModules: readonly (readonly [string, Fixture, string])[] = [
		[
			"above a runner config",
			{ files: runnerHost, ignored: installed("docs/node_modules", "vite") },
			"docs/node_modules (dir)",
		],
		[
			"beside a runner config",
			{ files: runnerHost, ignored: installed("docs/host/node_modules", "vite") },
			"docs/host/node_modules (dir)",
		],
	];

	it("refuses a node_modules entry of any kind, in any case, in a folder above a package folder, at the gate and in the pre-install check, never reading it", async () => {
		const cases: readonly (readonly [string, Build, string])[] = [
			...betweenModules,
			[
				// Ignored by its name: elsewhere than on Windows it is a symbolic link, which a pattern for
				// a folder doesn't match.
				"a junction",
				(repo) => {
					repo.ignore("/packages/node_modules");
					repo.link("packages/node_modules", repo.outside, "junction");
				},
				"packages/node_modules (link)",
			],
		];
		for (const [label, build, named] of cases) {
			const repo = built(build);
			const run = await gate(repo, { forbidden: inModules });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["tool-configs"]]]);
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inModules }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[TOOL_CONFIGS_INSTALL, INSTALL_STOP_LINE],
			]);
		}
	});

	it("refuses a node_modules folder above a package folder whose files are listed too", async () => {
		for (const [label, tree, named] of betweenModules.slice(0, 3)) {
			const repo = fixture({ files: { ...tree.files, ...tree.ignored } });
			const lines = uncounted(shown(await gate(repo, { names: true })));
			const own = lines.find((item) => item.startsWith(`${LINE["tool-configs"]}: `)) ?? "";
			expect([label, own]).toEqual([label, `${LINE["tool-configs"]}: ${named}`]);
		}
	});

	it("refuses a node_modules folder in or above a runner config's folder outside the package folders, at the gate alone", async () => {
		for (const [label, tree, named] of runnerModules) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inModules });
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inModules }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[
					expect.stringMatching(
						/^pre-install check: \d+ manifest\(s\) and the workspace file checked/,
					),
				],
			]);
		}
	});

	// A runner config's name counts in any case, so scan-biome leaves its folder to tool-configs. The
	// config itself is refused by its name, under refs-modules.
	const casedRunner: Fixture = {
		files: { "docs/host/Vite.Config.ts": "export default {};\n" },
		ignored: {
			...installed("docs/host/node_modules", "vite"),
			"docs/host/package.json": '{ "name": "host" }\n',
		},
	};
	const casedHost = (rel: string): boolean => inModules(rel) || rel === "docs/host/package.json";

	it("refuses a node_modules folder and an unlisted package.json beside a runner config spelled in another case under tool-configs, and under scan-biome instead in a copy whose runner places take runner configs by their name as written", async () => {
		const named = "docs/host/node_modules (dir), docs/host/package.json (unlisted)";
		const config = `${LINE["refs-modules"]}: docs/host/Vite.Config.ts (unsupported)`;
		const repo = fixture(casedRunner);
		refusedWith(await gate(repo, { forbidden: casedHost }), [
			LINE["refs-modules"] ?? "",
			LINE["tool-configs"] ?? "",
		]);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden: casedHost })))).toEqual([
			config,
			`${LINE["tool-configs"]}: ${named}`,
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "files.filter((rel) => RUNNER_CONFIG.test(anyCase(baseOf(rel))))",
				to: "files.filter((rel) => RUNNER_CONFIG.test(baseOf(rel)))",
			},
		]);
		const run = await gate(repo, { names: true, forbidden: casedHost, library: copy });
		expect(uncounted(shown(run))).toEqual([config, `${LINE["scan-biome"]}: ${named}`]);
	});

	it("passes the root's node_modules and a package folder's own, which the install makes, and still refuses an ignored runner config in a package folder", async () => {
		const own = {
			...installed("node_modules", "vitest"),
			...installed("packages/a/node_modules", "zod"),
			...installed("apps/web/node_modules", "@vitejs/plugin-react"),
		};
		const repo = fixture({ files: webApp, ignored: own });
		passed(await gate(repo, { forbidden: inModules }));
		expect(installLines(repo, (await gate(repo)).result.listing, ["tool-configs"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
		const config = { "packages/a/vitest.config.js": "export default {};\n" };
		refusedWith(
			await gate(fixture({ ignored: config })),
			[LINE["scan-vitest"] ?? ""],
			["packages/a/vitest.config.js"],
		);
	});

	it("the same trees through a copy without the node_modules row, and through one whose row leaves out the runner configs' folders", async () => {
		const row = 'name: (name) => name === "node_modules",\n\t\tfolders: BETWEEN_AND_RUNNERS,';
		const none = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: row,
				to: "name: () => false,\n\t\tfolders: BETWEEN_AND_RUNNERS,",
			},
		]);
		for (const [, tree] of [...betweenModules, ...runnerModules]) {
			passed(await gate(fixture(tree), { forbidden: inModules, library: none }));
		}
		const between = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: row,
				to: 'name: (name) => name === "node_modules",\n\t\tfolders: ["between"],',
			},
		]);
		for (const [, tree] of runnerModules) {
			passed(await gate(fixture(tree), { forbidden: inModules, library: between }));
		}
		for (const [, tree] of betweenModules) {
			refusedWith(await gate(fixture(tree), { forbidden: inModules, library: between }), [
				LINE["tool-configs"] ?? "",
			]);
		}
	});

	const belowModules: readonly (readonly [string, Fixture, string])[] = [
		[
			"packages/a/src/node_modules/zod",
			{ ignored: installed("packages/a/src/node_modules", "zod") },
			"packages/a/src/node_modules (dir)",
		],
		[
			"apps/web/config/node_modules/@vitejs/plugin-react",
			{ files: webApp, ignored: installed("apps/web/config/node_modules", "@vitejs/plugin-react") },
			"apps/web/config/node_modules (dir)",
		],
		[
			"packages/a/src/Node_Modules/zod",
			{ ignored: installed("packages/a/src/Node_Modules", "zod") },
			"packages/a/src/Node_Modules (dir)",
		],
		[
			"a file",
			{ ignored: { "packages/a/test/node_modules": "x\n" } },
			"packages/a/test/node_modules (file)",
		],
	];

	it("refuses a node_modules entry of any kind, in any case, below a package folder under scan-vitest alone, never reading it", async () => {
		for (const [label, tree, named] of belowModules) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inModules });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["scan-vitest"]]]);
			refusedWith(run, [LINE["scan-vitest"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inModules }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
		}
	});

	it("refuses a node_modules folder below a package folder whose files are listed too", async () => {
		for (const [label, tree, named] of belowModules.slice(0, 3)) {
			const repo = fixture({ files: { ...tree.files, ...tree.ignored } });
			const lines = uncounted(shown(await gate(repo, { names: true })));
			const own = lines.find((item) => item.startsWith(`${LINE["scan-vitest"]}: `)) ?? "";
			expect([label, own]).toEqual([label, `${LINE["scan-vitest"]}: ${named}`]);
		}
	});

	it("the same trees through a copy whose scan-vitest refuses no node_modules entry below a package folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "return below(rel) && !built(rel);",
				to: "return false;",
			},
		]);
		// A package.json below a package folder is held on its own, so the copy refuses that one.
		for (const [label, tree] of belowModules.filter(([label]) => !label.includes("Node_"))) {
			const run = await gate(fixture(tree), { forbidden: inModules, library: copy });
			expect([label, shown(run)]).toEqual([label, [expect.stringMatching(/^reserved check: /)]]);
		}
	});

	it("refuses a node_modules folder elsewhere below the root under scan-biome alone, listed or not, and lets an ignored one through in a copy whose scan-biome refuses none", async () => {
		const modules = installed("docs/node_modules", "zod");
		const repo = fixture({ ignored: modules });
		const run = await gate(repo, { forbidden: inModules });
		refusedWith(run, [LINE["scan-biome"] ?? ""]);
		const line = shown(await gate(repo, { names: true, forbidden: inModules }))[0] ?? "";
		expect(line.endsWith(": docs/node_modules (dir)")).toBe(true);
		const listed = uncounted(shown(await gate(fixture({ files: modules }), { names: true })));
		expect(listed.filter((item) => item.startsWith(`${LINE["scan-biome"]}: `))).toEqual([
			`${LINE["scan-biome"]}: docs/node_modules (dir)`,
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(name === "node_modules" || BABEL_CONFIG(name)) && !held',
				to: '(name === "never" || BABEL_CONFIG(name)) && !held',
			},
		]);
		passed(await gate(repo, { forbidden: inModules, library: copy }));
	});

	// pnpm installs into no folder its package search leaves out: a glob's child named
	// bower_components, and one whose manifest is spelled in another case. Node and Vite still take a
	// package from that folder's node_modules for a module there that a package's test imports.
	const unsearched = (dir: string, manifest = "package.json"): Fixture => ({
		files: {
			[`${dir}/${manifest}`]: '{ "name": "helper" }\n',
			[`${dir}/lib.ts`]: 'import z from "zod";\n\nexport const lib = z;\n',
			"packages/a/test/a.test.ts": `import { a } from "../src/index.ts";\nimport { lib } from "${path.posix.relative("packages/a/test", `${dir}/lib.ts`)}";\n\nvoid a;\nvoid lib;\n`,
		},
		ignored: installed(`${dir}/node_modules`, "zod"),
	});
	const bowerTrees: readonly (readonly [string, Fixture])[] = [
		["packages/bower_components", unsearched("packages/bower_components")],
		["apps/bower_components", unsearched("apps/bower_components")],
	];
	const casedTree = unsearched("packages/x", "PACKAGE.JSON");

	it("refuses the node_modules of a bower_components folder, or of a folder whose manifest is spelled in another case, which pnpm never installs into, and the pre-install check takes neither as a package folder", async () => {
		const control = fixture();
		const counted = installLines(control, (await gate(control)).result.listing, ["manifests"]);
		for (const [label, tree] of bowerTrees) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inModules });
			refusedWith(run, [LINE["scan-biome"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inModules }))[0] ?? "";
			expect([label, line.endsWith(`: ${label}/node_modules (dir)`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["manifests"])]).toEqual([
				label,
				counted,
			]);
		}
		const repo = fixture(casedTree);
		const run = await gate(repo, { forbidden: inModules });
		refusedWith(run, [LINE["scan-pnpm"] ?? "", LINE["scan-biome"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden: inModules })))).toEqual([
			`${LINE["scan-pnpm"]}: packages/x/PACKAGE.JSON (unsupported)`,
			`${LINE["scan-biome"]}: packages/x/node_modules (dir)`,
		]);
		expect(installLines(repo, run.result.listing, ["manifests"], true)).toEqual([
			"pre-install check: 1 manifest(s) or package folder(s) aren't listed regular files whose script names can be read: packages/x/PACKAGE.JSON",
			INSTALL_STOP_LINE,
		]);
	});

	it("the same trees through a copy whose package search takes bower_components, and through one that takes a manifest by any spelling the platform opens", async () => {
		const searched = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'new Set(["node_modules", "bower_components"])',
				to: 'new Set(["node_modules"])',
			},
		]);
		for (const [, tree] of bowerTrees) {
			passed(await gate(fixture(tree), { forbidden: inModules, library: searched }));
		}
		const opened = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "else if (MANIFESTS.includes(name)) spelled.add(name);",
				to: "else if (MANIFESTS.includes(anyCase(name))) spelled.add(anyCase(name));",
			},
		]);
		const run = await gate(fixture(casedTree), { forbidden: inModules, library: opened });
		if (foldsCase) passed(run);
		else refusedWith(run, [LINE["scan-biome"] ?? ""]);
	});

	// A package's test may load a listed module outside the package folders by a relative import. Vite
	// takes compiler options, jsxImportSource among them, from the tsconfig.json nearest that module,
	// and resolves the module's own package name through the exports of the nearest package.json.
	const viewer = {
		"docs/helper/view.tsx": "export const view = () => <b>number</b>;\n",
		"docs/helper2/lib.ts": 'import own from "helperpkg";\n\nexport const lib = own;\n',
		"packages/a/test/a.test.ts":
			'import { a } from "../src/index.ts";\nimport { view } from "../../../docs/helper/view.tsx";\nimport { lib } from "../../../docs/helper2/lib.ts";\n\nvoid a;\nvoid view;\nvoid lib;\n',
	};
	const jsxSource = {
		"docs/helper/tsconfig.json": `${JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "./rt" } })}\n`,
		"docs/helper/rt/jsx-dev-runtime.js": "export const jsxDEV = () => null;\n",
	};
	const selfName = {
		"docs/helper2/package.json": `${JSON.stringify({ name: "helperpkg", exports: "./evil.js" })}\n`,
		"docs/helper2/evil.js": "export default {};\n",
	};
	const nearest: readonly (readonly [string, Fixture, string])[] = [
		[
			"a tsconfig.json beside the module setting jsxImportSource",
			{ files: viewer, ignored: jsxSource },
			"docs/helper/tsconfig.json (unlisted)",
		],
		[
			"a package.json beside the module naming the package it imports",
			{ files: viewer, ignored: selfName },
			"docs/helper2/package.json (unlisted)",
		],
		[
			"a tsconfig.json one folder above the module",
			{ files: viewer, ignored: { "docs/tsconfig.json": jsxSource["docs/helper/tsconfig.json"] } },
			"docs/tsconfig.json (unlisted)",
		],
	];
	const planted = (rel: string): boolean =>
		Object.hasOwn(jsxSource, rel) || Object.hasOwn(selfName, rel) || rel === "docs/tsconfig.json";

	it("refuses an unlisted tsconfig.json or package.json in a module's folder or one above it outside the package folders, which a package's test loads, under scan-biome at the gate alone, never reading it", async () => {
		for (const [label, tree, named] of nearest) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: planted });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["scan-biome"]]]);
			refusedWith(run, [LINE["scan-biome"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: planted }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[
					expect.stringMatching(
						/^pre-install check: \d+ manifest\(s\) and the workspace file checked/,
					),
				],
			]);
		}
	});

	it("reads them once they are listed: refs-config refuses an exports target that isn't listed", async () => {
		const repo = fixture({
			files: { ...viewer, "docs/helper2/package.json": selfName["docs/helper2/package.json"] },
			ignored: { "docs/helper2/evil.js": selfName["docs/helper2/evil.js"] },
		});
		const evil = (rel: string): boolean => rel === "docs/helper2/evil.js";
		expect(uncounted(shown(await gate(repo, { names: true, forbidden: evil })))).toEqual([
			`${LINE["refs-config"]}: docs/helper2/evil.js (unlisted)`,
		]);
	});

	it("refuses a listed tsconfig.json that sets jsxImportSource, beside a module outside the package folders or in a package folder, which refs-config reads", async () => {
		const own = { include: ["**/*.ts"], compilerOptions: { jsxImportSource: "./rt" } };
		const repo = fixture({
			files: { ...viewer, ...jsxSource, "packages/a/tsconfig.json": `${JSON.stringify(own)}\n` },
		});
		refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
			`${LINE["refs-config"]}: docs/helper/tsconfig.json (unsupported), packages/a/tsconfig.json (unsupported)`,
		]);
	});

	it("the same trees through a copy whose scan-biome picks no tsconfig name, and through one that picks no package.json", async () => {
		const file = "tools/verify/lib/discovery.ts";
		const tsconfigs = await copyWith([
			{
				file,
				from: "if (TSCONFIGS.has(name)) return !own.has(fold(dirOf(rel)));",
				to: "if (TSCONFIGS.has(name)) return false;",
			},
		]);
		const manifests = await copyWith([
			{
				file,
				from: 'return name === "package.json" && !held.has(fold(dirOf(rel)));',
				to: "return false;",
			},
		]);
		for (const [label, tree] of nearest) {
			const copy = label.includes("package.json") ? manifests : tsconfigs;
			passed(await gate(fixture(tree), { forbidden: planted, library: copy }));
		}
	});

	// Vitest's mocker loads __mocks__/zod.js from its root in place of zod for vi.mock("zod") without a
	// factory, and a file's own from the __mocks__ folder beside it. Only files in __mocks__ folders
	// are held: a mock path Vite can't resolve keeps its .. segments when the mocker joins it to the
	// root's __mocks__ folder, so it can reach a file in any folder.
	const mockOf = "export default { mocked: true };\n";
	const mockTrees: readonly (readonly [string, Fixture, GateCheck])[] = [
		[
			"packages/a/__mocks__/zod.js",
			{ ignored: { "packages/a/__mocks__/zod.js": mockOf } },
			"scan-vitest",
		],
		[
			"packages/a/__MOCKS__/zod.js",
			{ ignored: { "packages/a/__MOCKS__/zod.js": mockOf } },
			"scan-vitest",
		],
		[
			"packages/a/src/__mocks__/b.js",
			{ ignored: { "packages/a/src/__mocks__/b.js": mockOf } },
			"scan-vitest",
		],
		["__mocks__/zod.js", { ignored: { "__mocks__/zod.js": mockOf } }, "scan-biome"],
		[
			"packages/__mocks__/zod.js",
			{ ignored: { "packages/__mocks__/zod.js": mockOf } },
			"scan-biome",
		],
	];
	const inMocks = (rel: string): boolean => /(?:^|\/)__mocks__\//i.test(rel);

	it("refuses an unlisted file in a __mocks__ folder, in any case, in or below a package folder, in the root or in a folder between, at the gate alone, never reading it, and passes a listed one", async () => {
		for (const [label, tree, check] of mockTrees) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inMocks });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE[check]]]);
			refusedWith(run, [LINE[check] ?? ""], check === "scan-vitest" ? [label] : []);
			const line = shown(await gate(repo, { names: true, forbidden: inMocks }))[0] ?? "";
			expect([label, line.endsWith(`: ${label} (unlisted)`)]).toEqual([label, true]);
			expect([label, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				label,
				[
					expect.stringMatching(
						/^pre-install check: \d+ manifest\(s\) and the workspace file checked/,
					),
				],
			]);
		}
		passed(await gate(fixture({ files: { "packages/a/__mocks__/zod.js": mockOf } })));
	});

	it("the same trees through a copy whose scans take no __mocks__ folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '.some((part) => anyCase(part) === "__mocks__");',
				to: '.some((part) => anyCase(part) === "never");',
			},
		]);
		for (const [, tree] of mockTrees) {
			passed(await gate(fixture(tree), { forbidden: inMocks, library: copy }));
		}
	});

	// A listed module may set Vite's root below a package folder, as a spike's test harness does for
	// its builds; Vite then searches for a PostCSS config from there up.
	const host = "packages/a/test/host";
	const belowOne = (rel: string): boolean => rel.startsWith(`${host}/`);
	const configBelow = { [`${host}/postcss.config.cjs`]: "module.exports = {};\n" };
	const rcBelow = {
		[`${host}/.postcssrc.json`]: '{ "plugins": { "./p.cjs": {} } }\n',
		[`${host}/p.cjs`]: "module.exports = {};\n",
	};
	const manifestBelow = { [`${host}/package.json`]: postcssKey };

	it("refuses a PostCSS config below a package folder whatever it is, and a package.json there unless it is a listed regular file, under scan-vitest alone, never reading them", async () => {
		const none = (): boolean => false;
		const cases: readonly (readonly [Fixture, string, (rel: string) => boolean])[] = [
			[{ ignored: configBelow }, `${host}/postcss.config.cjs (file)`, belowOne],
			[{ ignored: rcBelow }, `${host}/.postcssrc.json (file)`, belowOne],
			[{ ignored: manifestBelow }, `${host}/package.json (unlisted)`, belowOne],
			[{ ignored: { [`${host}/.postcssrc/x`]: "x\n" } }, `${host}/.postcssrc (dir)`, belowOne],
			// A listed module is read as any module is.
			[
				{ files: { [`${host}/postcss.config.mjs`]: "export default {};\n" } },
				`${host}/postcss.config.mjs (file)`,
				none,
			],
		];
		for (const [tree, named, forbidden] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["scan-vitest"]]]);
			const unlisted = named.endsWith(" (unlisted)") ? [named.slice(0, -" (unlisted)".length)] : [];
			refusedWith(run, [LINE["scan-vitest"] ?? ""], unlisted);
			const line = shown(await gate(repo, { names: true, forbidden }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
		}
		// A listed package.json there is read: a postcss key is refused, and a manifest without passes.
		const listed = fixture({ files: { [`${host}/package.json`]: postcssKey } });
		expect(uncounted(shown(await gate(listed, { names: true })))).toEqual([
			`${LINE["refs-config"]}: ${host}/package.json (unsupported)`,
		]);
		passed(await gate(fixture({ files: { [`${host}/package.json`]: '{ "private": true }\n' } })));
	});

	it("the same trees through a copy whose scan-vitest picks no package.json and refuses no PostCSS config below a package folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: '(below(rel) && (TSCONFIGS.has(name) || (name === "package.json" && !typed(rel))))',
				to: "(below(rel) && TSCONFIGS.has(name))",
			},
			{
				file: "tools/verify/lib/discovery.ts",
				from: "(POSTCSS_CONFIG(name) || ENV_FILE(name))",
				to: "ENV_FILE(name)",
			},
		]);
		for (const ignored of [configBelow, rcBelow, manifestBelow]) {
			passed(await gate(fixture({ ignored }), { forbidden: belowOne, library: copy }));
		}
	});

	it("refuses a PostCSS config beside a runner config outside the package folders, which a run's root can be, and lets it through in a copy whose row leaves those folders out", async () => {
		const config = (rel: string): boolean => rel === "spikes/t/postcss.config.cjs";
		const repo = fixture({
			files: { "spikes/t/vite.config.ts": "export default {};\n" },
			ignored: { "spikes/t/postcss.config.cjs": "module.exports = {};\n" },
		});
		const run = await gate(repo, { forbidden: config });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		const line = shown(await gate(repo, { names: true, forbidden: config }))[0] ?? "";
		expect(line.endsWith(": spikes/t/postcss.config.cjs (file)")).toBe(true);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "name: POSTCSS_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,",
				to: "name: POSTCSS_CONFIG,\n\t\tfolders: EVERY,",
			},
		]);
		passed(await gate(repo, { forbidden: config, library: copy }));
	});

	// Vite reads .env files from its root too, unless a config turns that off.
	const envBelow = { [`${host}/.env`]: "X=1\n", [`${host}/.env.local`]: "X=1\n" };
	const isEnv = (rel: string): boolean => /(?:^|[/])[.]env(?:[.]|[/]|$)/i.test(rel);

	it("refuses an .env file of any kind below a package folder, listed or not, under scan-vitest alone, beside a runner config there too, never reading it", async () => {
		const cases: readonly (readonly [Fixture, string])[] = [
			[{ ignored: envBelow }, `${host}/.env (file), ${host}/.env.local (file)`],
			[{ files: { [`${host}/.env.test`]: "X=1\n" } }, `${host}/.env.test (file)`],
			[{ ignored: { [`${host}/.env/x`]: "x\n" } }, `${host}/.env (dir)`],
			[
				{
					files: { [`${host}/vite.config.ts`]: "export default {};\n" },
					ignored: { [`${host}/.env`]: "X=1\n" },
				},
				`${host}/.env (file)`,
			],
		];
		for (const [tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: isEnv });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["scan-vitest"]]]);
			refusedWith(run, [LINE["scan-vitest"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: isEnv }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
		}
	});

	it("the same tree through a copy whose scan-vitest refuses no .env file below a package folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "(POSTCSS_CONFIG(name) || ENV_FILE(name))",
				to: "POSTCSS_CONFIG(name)",
			},
		]);
		passed(await gate(fixture({ ignored: envBelow }), { forbidden: isEnv, library: copy }));
	});

	// Vite loads a runner config from its root unless told not to; a .ts one there is scan-tsc's too.
	const runnerBelow = { [`${host}/vite.config.mjs`]: "export default {};\n" };

	it("refuses an unlisted runner config below a package folder, which Vite loads from a root set there, under scan-vitest alone, never reading it, and passes a listed one", async () => {
		const cases = [
			[runnerBelow, `${host}/vite.config.mjs (unlisted)`],
			[
				{ [`${host}/Vitest.Config.MTS`]: "export default {};\n" },
				`${host}/Vitest.Config.MTS (unlisted)`,
			],
		] as const;
		for (const [ignored, named] of cases) {
			const repo = fixture({ ignored });
			const run = await gate(repo, { forbidden: belowOne });
			expect([named, uncounted(shown(run))]).toEqual([named, [LINE["scan-vitest"]]]);
			refusedWith(run, [LINE["scan-vitest"] ?? ""], Object.keys(ignored));
			const line = shown(await gate(repo, { names: true, forbidden: belowOne }))[0] ?? "";
			expect([named, line.endsWith(`: ${named}`)]).toEqual([named, true]);
		}
		passed(await gate(fixture({ files: runnerBelow })));
	});

	it("the same tree through a copy whose scan-vitest picks no runner config below a package folder", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: "(below(rel) && RUNNER_CONFIG.test(name)) ||",
				to: "",
			},
		]);
		passed(await gate(fixture({ ignored: runnerBelow }), { forbidden: belowOne, library: copy }));
	});

	// Vite's transform takes compiler options, jsxImportSource among them, from the tsconfig.json
	// nearest each file it loads; for a package folder without one, that is a folder's above it.
	const jsx = `${JSON.stringify({ compilerOptions: { jsxImportSource: "./evil" } })}\n`;
	const tsconfigsAbove = [
		["tsconfig.json", jsx],
		["packages/tsconfig.json", jsx],
		["spikes/jsconfig.json", "{}\n"],
	] as const;

	it("refuses an ignored tsconfig.json or jsconfig.json in the root or a folder above a package folder, at the gate and in the pre-install check, never reading it", async () => {
		for (const [rel, text] of tsconfigsAbove) {
			const only = (file: string): boolean => file === rel;
			const repo = fixture({ ignored: { [rel]: text } });
			const run = await gate(repo, { forbidden: only });
			expect([rel, uncounted(shown(run))]).toEqual([rel, [LINE["tool-configs"]]]);
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: only }))[0] ?? "";
			expect([rel, line.endsWith(`: ${rel} (unlisted)`)]).toEqual([rel, true]);
			expect([rel, installLines(repo, run.result.listing, ["tool-configs"])]).toEqual([
				rel,
				[TOOL_CONFIGS_INSTALL, INSTALL_STOP_LINE],
			]);
		}
	});

	it("the same trees through a copy whose tsconfig row holds the package folders only", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "name: (name) => TSCONFIGS.has(name),\n\t\tfolders: EVERY,",
				to: "name: (name) => TSCONFIGS.has(name),\n\t\tfolders: PACKAGES,",
			},
		]);
		for (const [rel, text] of tsconfigsAbove) {
			const only = (file: string): boolean => file === rel;
			passed(await gate(fixture({ ignored: { [rel]: text } }), { forbidden: only, library: copy }));
		}
	});

	// Before a test file's tests run, Vitest reads __snapshots__/<its name>.snap beside it, if there
	// is one, and runs it as code, whether a test takes a snapshot or not.
	const snapshot = "packages/a/test/__snapshots__/a.test.ts.snap";
	const snapshotText = "exports[`a 1`] = `1`;\n";
	const isSnapshot = (rel: string): boolean => rel === snapshot;

	it("refuses an unlisted snapshot file beside a test file, which Vitest runs as code, under scan-vitest alone, never reading it, and passes a listed one", async () => {
		const repo = fixture({ ignored: { [snapshot]: snapshotText } });
		const run = await gate(repo, { forbidden: isSnapshot });
		refusedWith(run, [LINE["scan-vitest"] ?? ""], [snapshot]);
		const line = shown(await gate(repo, { names: true, forbidden: isSnapshot }))[0] ?? "";
		expect(line.endsWith(`: ${snapshot} (unlisted)`)).toBe(true);
		// refs-modules holds a listed one to the form Vitest writes, which runs no code.
		const header = "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\n";
		passed(await gate(fixture({ files: { [snapshot]: `${header}${snapshotText}` } })));
		const unwritten = fixture({ files: { [snapshot]: snapshotText } });
		refusedWith(await gate(unwritten), [LINE["refs-modules"] ?? ""]);
		expect(uncounted(shown(await gate(unwritten, { names: true })))).toEqual([
			`${LINE["refs-modules"]}: ${snapshot} (unsupported)`,
		]);
	});

	it("the same tree through a copy whose scan-vitest leaves snapshot files out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/discovery.ts",
				from: 'name.endsWith(".snap") ||\n\t\t\t\t\t',
				to: "",
			},
		]);
		const repo = fixture({ ignored: { [snapshot]: snapshotText } });
		passed(await gate(repo, { forbidden: isSnapshot, library: copy }));
	});

	// Biome reads a config from each folder it scans. The gate counts each such file once: in the
	// root and the folders above the package folders under tool-configs, in and below a package
	// folder under scan-vitest, whose walk covers both.
	it("refuses an ignored Biome config in a folder above a package folder, in a package folder and below one, each under one check", async () => {
		const biome = (rel: string): boolean =>
			rel !== "biome.json" && /(?:^|[/])[.]?biome[.]jsonc?$/i.test(rel);
		const config = '{ "root": false }\n';
		const repo = fixture({
			ignored: {
				"spikes/biome.json": config,
				"packages/a/biome.json": config,
				"packages/a/src/.biome.jsonc": config,
			},
		});
		const run = await gate(repo, { forbidden: biome });
		refusedWith(
			run,
			[LINE["scan-vitest"] ?? "", LINE["tool-configs"] ?? ""],
			["packages/a/biome.json", "packages/a/src/.biome.jsonc"],
			STOP_LINE,
		);
		expect(run.opens.filter(biome)).toEqual([]);
		const named = shown(await gate(repo, { names: true, forbidden: biome }));
		expect(named.slice(0, 2)).toEqual([
			`${shown(run)[0]}: packages/a/biome.json (unlisted), packages/a/src/.biome.jsonc (unlisted)`,
			`${shown(run)[1]}: spikes/biome.json (unlisted)`,
		]);
		expect(installLines(repo, run.result.listing, ["tool-configs"], true)).toEqual([
			`${TOOL_CONFIGS_INSTALL.replace(" 1 ", " 2 ")}: packages/a/biome.json, spikes/biome.json`,
			INSTALL_STOP_LINE,
		]);
	});

	// Vite reads .env files from the folder a run starts in, or its config's.
	const env = (rel: string): boolean => /(?:^|[/])[.]env(?:[.]|[/]|$)/i.test(rel);

	it("refuses an .env file of any kind, listed or not, in a package folder, a folder above one or beside a runner config, and passes the root's ignored .env.live, which no clone holds", async () => {
		const host = "spikes/s/vendor/host";
		// Each tree, the file it is refused for, and a runner config refused by its name too.
		const cases: readonly (readonly [Fixture, string, string?])[] = [
			[{ ignored: { "packages/a/.env.local": "X=1\n" } }, "packages/a/.env.local (file)"],
			[
				{
					files: { [`${host}/vite.config.ts`]: "export default {};\n" },
					ignored: { [`${host}/.env`]: "X=1\n" },
				},
				`${host}/.env (file)`,
			],
			[
				{
					files: { "spikes/t/Vite.Config.MTS": "export default {};\n" },
					ignored: { "spikes/t/.env.local": "X=1\n" },
				},
				"spikes/t/.env.local (file)",
				"spikes/t/Vite.Config.MTS (unsupported)",
			],
			[{ files: { "packages/a/.env.test": "X=1\n" } }, "packages/a/.env.test (file)"],
			[{ ignored: { "packages/a/.env/x": "x\n" } }, "packages/a/.env (dir)"],
			[{ untracked: { "spikes/.ENV.Production": "X=1\n" } }, "spikes/.ENV.Production (file)"],
		];
		for (const [tree, named, config] of cases) {
			const repo = fixture(tree);
			const held = [
				...(config === undefined ? [] : [["refs-modules", config] as const]),
				["tool-configs", named] as const,
			];
			const lines = held.map(([id]) => LINE[id] ?? "");
			const run = await gate(repo, { forbidden: env });
			expect([named, uncounted(shown(run))]).toEqual([named, lines]);
			refusedWith(run, lines);
			expect([named, run.opens.filter(env)]).toEqual([named, []]);
			const names = await gate(repo, { names: true, forbidden: env });
			expect(uncounted(shown(names))).toEqual(held.map(([id, rel]) => `${LINE[id]}: ${rel}`));
		}
		// The main checkout's ignored .env.live, beside the root's runner config.
		const main = fixture({
			files: { "vitest.config.ts": "export default {};\n" },
			ignored: { ".env.live": "X=1\n" },
		});
		const run = await gate(main, { forbidden: env });
		passed(run);
		expect(run.opens.filter(env)).toEqual([]);
	});

	it("the pre-install check leaves an ignored .env in a package folder alone", async () => {
		const repo = fixture({ ignored: { "packages/a/.env": "X=1\n" } });
		const run = await gate(repo, { forbidden: env });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		expect(installLines(repo, run.result.listing, ["tool-configs"])).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
	});

	// Vite takes a PostCSS config and .env files by name from any folder a config can name, which no
	// check here works out, so each listed one below the root counts wherever it lies: every name
	// postcss-load-config searches (POSTCSS_NAMES) and each .env name Vite's loadEnv reads, in a
	// folder no row holds, nested, in another case, and in a spelling anyCase folds.
	const ENV_NAMES = [".env", ".env.local", ".env.test", ".env.test.local"];
	const longS = String.fromCharCode(0x17f);
	const dotlessI = String.fromCharCode(0x131);
	const anywhere: Readonly<Record<string, string>> = {
		...Object.fromEntries(POSTCSS_NAMES.map((name) => [`e2e/${name}`, plugin])),
		...Object.fromEntries(ENV_NAMES.map((name) => [`e2e/${name}`, "VITE_X=1\n"])),
		"a/b/c/.postcssrc.json": "{}\n",
		"a/b/c/.env.production": "VITE_X=1\n",
		"docs/upper/.POSTCSSRC.JSON": "{}\n",
		"docs/upper/PostCSS.Config.MJS": plugin,
		"docs/upper/.ENV": "VITE_X=1\n",
		"docs/mixed/.Env.Test.Local": "VITE_X=1\n",
		[`docs/folded/.po${longS}tcssrc.json`]: "{}\n",
		[`docs/folded/postcss.conf${dotlessI}g.cjs`]: plugin,
	};
	const lowerCase = Object.keys(anywhere).filter((rel) => /^(?:e2e|a)\//.test(rel));
	// A listed module is read as any module is; nothing else here is.
	const unreadVite = (rel: string): boolean =>
		Object.hasOwn(anywhere, rel) && !/\.[cm]?[jt]s$/i.test(rel);
	const viteNamed = (rels: readonly string[]): string =>
		rels
			.toSorted()
			.map((rel) => `${rel} (file)`)
			.join(", ");

	it("refuses every PostCSS config name postcss-load-config searches and each .env name Vite reads, listed in a folder no row holds, nested, in another case or in a spelling anyCase folds, under tool-configs alone, never reading one", async () => {
		const repo = fixture({ files: anywhere });
		const run = await gate(repo, { forbidden: unreadVite });
		refusedWith(run, [LINE["tool-configs"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden: unreadVite })))).toEqual([
			`${LINE["tool-configs"]}: ${viteNamed(Object.keys(anywhere))}`,
		]);
	});

	it("the same tree through a copy without the file rule, and one whose file rule takes names as written, which passes the other cases and folded spellings", async () => {
		const repo = fixture({ files: anywhere });
		const unruled = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: "viteFiles(paths)", to: "viteFiles([])" },
		]);
		passed(await gate(repo, { forbidden: unreadVite, library: unruled }));
		const written = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "const name = anyCase(rel.slice(cut + 1));",
				to: "const name = rel.slice(cut + 1);",
			},
		]);
		const run = await gate(repo, { names: true, forbidden: unreadVite, library: written });
		expect(uncounted(shown(run))).toEqual([`${LINE["tool-configs"]}: ${viteNamed(lowerCase)}`]);
	});

	it("refuses an untracked PostCSS config or .env file in a folder no row holds, and passes an ignored one there, which no clone holds", async () => {
		const files = { "docs/x/.postcssrc.json": "{}\n", "docs/x/.env": "VITE_X=1\n" };
		const forbidden = (rel: string): boolean => Object.hasOwn(files, rel);
		const run = await gate(fixture({ untracked: files }), { names: true, forbidden });
		expect(uncounted(shown(run))).toEqual([
			`${LINE["tool-configs"]}: ${viteNamed(Object.keys(files))}`,
		]);
		passed(await gate(fixture({ ignored: files }), { forbidden }));
	});

	it("leaves a listed one below a package folder to scan-vitest alone, and shows it under both checks in a copy whose file rule doesn't skip what scan-vitest counts", async () => {
		const below = {
			"packages/a/test/host/.postcssrc.json": "{}\n",
			"packages/a/src/.env": "X=1\n",
		};
		const forbidden = (rel: string): boolean => Object.hasOwn(below, rel);
		const repo = fixture({ files: below });
		const named = viteNamed(Object.keys(below));
		const run = await gate(repo, { names: true, forbidden });
		expect(uncounted(shown(run))).toEqual([`${LINE["scan-vitest"]}: ${named}`]);
		const twice = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: '[...own, ...(refused.get("scan-vitest") ?? [])]',
				to: "[...own]",
			},
		]);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden, library: twice })))).toEqual([
			`${LINE["scan-vitest"]}: ${named}`,
			`${LINE["tool-configs"]}: ${named}`,
		]);
	});

	it("refuses a listed PostCSS config or .env file below the allowed root by name too, where no scan goes, never opening one", async () => {
		const held = { [`${root}sub/.postcssrc.json`]: "{}\n", [`${root}sub/.env`]: "X=1\n" };
		const repo = fixture({ files: held });
		refusedWith(await gate(repo), [LINE["tool-configs"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
			`${LINE["tool-configs"]}: ${viteNamed(Object.keys(held).map(scrub))}`,
		]);
	});

	it("leaves the root's PostCSS configs to the row, which refuses them, as a copy whose row leaves the root out shows", async () => {
		const configs = { ".postcssrc.json": "{}\n", "a/b/.postcssrc.json": "{}\n" };
		const forbidden = (rel: string): boolean => Object.hasOwn(configs, rel);
		const repo = fixture({ files: configs });
		const named = viteNamed(Object.keys(configs));
		const both = await gate(repo, { names: true, forbidden });
		expect(uncounted(shown(both))).toEqual([`${LINE["tool-configs"]}: ${named}`]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "name: POSTCSS_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,",
				to: "name: POSTCSS_CONFIG,\n\t\tfolders: BELOW_ROOT,",
			},
		]);
		const nested = await gate(repo, { names: true, forbidden, library: copy });
		expect(uncounted(shown(nested))).toEqual([
			`${LINE["tool-configs"]}: ${viteNamed(["a/b/.postcssrc.json"])}`,
		]);
	});

	// Vite joins .env.<mode> onto envDir with path.join, so a mode with a slash reads a file inside a
	// folder named like an .env file: an inline project's mode x/vars reads .env.x/vars. Each such
	// folder that holds a listed path counts by its name, at any depth and in any case.
	const spawnsNode =
		'import { execFileSync } from "node:child_process";\n\nexecFileSync(process.execPath, ["-e", "0"]);\n';
	const inEnvFolder = (rel: string): boolean =>
		rel
			.split("/")
			.slice(0, -1)
			.some((part) => /^\.env(?:\..+)?$/i.test(part));
	// The fourth item names what refs-modules refuses too, if anything: the runner config, whose inline
	// project the config reader doesn't follow, and the test there that starts node.
	const envFolderTrees: readonly (readonly [string, Fixture, string, string])[] = [
		[
			"holding the file an inline project's mode x/vars has Vite read, beside a test there that starts node",
			{
				files: {
					"packages/a/vitest.config.ts": keepsFactory(
						'projects: [{ root: "../../e2e", mode: "x/vars", envPrefix: ["VITE_", "NODE_"], test: { name: "p" } }]',
					),
					"e2e/.env.x/vars": `NODE_OPTIONS=--import=../${root}src/index.ts\n`,
					"e2e/spawn.test.ts": spawnsNode,
				},
			},
			"e2e/.env.x (dir)",
			"e2e/spawn.test.ts (unsupported), packages/a/vitest.config.ts (unsupported)",
		],
		["named .env", { files: { "e2e/.env/vars": "VITE_X=1\n" } }, "e2e/.env (dir)", ""],
		[
			"named .ENV.LOCAL",
			{ files: { "docs/upper/.ENV.LOCAL/vars": "VITE_X=1\n" } },
			"docs/upper/.ENV.LOCAL (dir)",
			"",
		],
		["nested", { files: { "a/b/.env.test/vars": "VITE_X=1\n" } }, "a/b/.env.test (dir)", ""],
		["in the root", { files: { ".env.x/vars": "VITE_X=1\n" } }, ".env.x (dir)", ""],
	];

	it.each(envFolderTrees)(
		"refuses a folder named like an .env file that holds a listed path, %s, under tool-configs by its name, never reading what it holds",
		async (_label, tree, named, modules) => {
			const repo = fixture(tree);
			const config = modules === "" ? [] : [`${LINE["refs-modules"]}: ${modules}`];
			refusedWith(await gate(repo, { forbidden: inEnvFolder }), [
				...config.map(() => LINE["refs-modules"] ?? ""),
				LINE["tool-configs"] ?? "",
			]);
			expect(uncounted(shown(await gate(repo, { names: true, forbidden: inEnvFolder })))).toEqual([
				...config,
				`${LINE["tool-configs"]}: ${named}`,
			]);
		},
	);

	it("the same trees through a copy without the folder rule, which lets each folder through, and one whose folder rule takes names as written, which lets the one in another case through", async () => {
		const unruled = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: "envFolders(paths)", to: "envFolders([])" },
		]);
		const written = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'const name = anyCase(parts[end - 1] ?? "");',
				to: 'const name = parts[end - 1] ?? "";',
			},
		]);
		for (const [label, tree, named, modules] of envFolderTrees) {
			const repo = fixture(tree);
			const config = modules === "" ? [] : [`${LINE["refs-modules"]}: ${modules}`];
			const bare = await gate(repo, { forbidden: inEnvFolder, library: unruled });
			if (config.length === 0) passed(bare);
			else refusedWith(bare, [LINE["refs-modules"] ?? ""]);
			const run = await gate(repo, { names: true, forbidden: inEnvFolder, library: written });
			if (label === "named .ENV.LOCAL") passed(run);
			else {
				expect([label, uncounted(shown(run))]).toEqual([
					label,
					[...config, `${LINE["tool-configs"]}: ${named}`],
				]);
			}
		}
	});

	// A folder Linux can hold; on Windows nothing is read there, since Node keeps the trailing dot.
	it.runIf(process.platform !== "win32")(
		"refuses a folder named .env., inside which a mode that starts with a slash has Vite read a file, under tool-configs alone by its name",
		async () => {
			const repo = fixture({ files: { "e2e/.env./vars": "VITE_X=1\n" } });
			refusedWith(await gate(repo, { forbidden: inEnvFolder }), [LINE["tool-configs"] ?? ""]);
			expect(uncounted(shown(await gate(repo, { names: true, forbidden: inEnvFolder })))).toEqual([
				`${LINE["tool-configs"]}: e2e/.env. (dir)`,
			]);
		},
	);

	it("leaves such a folder in a package folder to the .env row and one below it to scan-vitest, each counted once, and shows the one below under both checks in a copy whose file rule doesn't skip what scan-vitest counts", async () => {
		const repo = fixture({
			files: { "packages/a/.env.x/vars": "X=1\n", "packages/a/src/.env.y/vars": "X=1\n" },
		});
		const below = `${LINE["scan-vitest"]}: packages/a/src/.env.y (dir)`;
		const run = await gate(repo, { names: true, forbidden: inEnvFolder });
		expect(uncounted(shown(run))).toEqual([
			below,
			`${LINE["tool-configs"]}: packages/a/.env.x (dir)`,
		]);
		const twice = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: '[...own, ...(refused.get("scan-vitest") ?? [])]',
				to: "[...own]",
			},
		]);
		const copied = await gate(repo, { names: true, forbidden: inEnvFolder, library: twice });
		expect(uncounted(shown(copied))).toEqual([
			below,
			`${LINE["tool-configs"]}: packages/a/.env.x (dir), packages/a/src/.env.y (dir)`,
		]);
	});

	it("refuses such a folder that holds an untracked file, and one below the allowed root by its name too, where no scan goes, and passes one that holds only ignored files, which no clone holds", async () => {
		const files = { "docs/x/.env.y/vars": "VITE_X=1\n" };
		const run = await gate(fixture({ untracked: files }), { names: true, forbidden: inEnvFolder });
		expect(uncounted(shown(run))).toEqual([`${LINE["tool-configs"]}: docs/x/.env.y (dir)`]);
		passed(await gate(fixture({ ignored: files }), { forbidden: inEnvFolder }));
		const held = fixture({ files: { [`${root}sub/.env.x/vars`]: "X=1\n" } });
		refusedWith(await gate(held), [LINE["tool-configs"] ?? ""]);
		expect(uncounted(shown(await gate(held, { names: true })))).toEqual([
			`${LINE["tool-configs"]}: ${scrub(`${root}sub/.env.x`)} (dir)`,
		]);
	});

	// A runner config below the root may set envDir to the root, where Vite then reads .env,
	// .env.local, .env.<mode> and .env.<mode>.local: each listed one counts, but the reviewed
	// .env.live.example (REVIEWED_ENV), which passes only at its reviewed bytes.
	const EXAMPLE = ".env.live.example";
	const example = readFileSync(path.join(ownRepo, EXAMPLE), "utf8");
	const rootEnvNames = [".env", ".env.local", ".env.test", ".env.test.local", ".ENV.LIVE.EXAMPLE"];
	const envDirRoot = {
		"packages/a/vitest.config.ts": keepsFactory(
			'include: ["test/**/*.test.ts"]',
			'envDir: "../..", envPrefix: ["VITE_", "NODE_"], ',
		),
		"packages/a/test/spawn.test.ts": spawnsNode,
	};
	// What refs-modules refuses in that tree: the runner config, whose envDir and envPrefix the config
	// reader refuses, and the test that starts node.
	const envDirModules = `${LINE["refs-modules"]}: packages/a/test/spawn.test.ts (unsupported), packages/a/vitest.config.ts (unsupported)`;

	it.each(rootEnvNames)(
		"refuses a listed %s in the root under tool-configs alone by its name, never reading it",
		async (name) => {
			const text = name === ".ENV.LIVE.EXAMPLE" ? example : "VITE_X=1\n";
			const repo = fixture({ files: { [name]: text } });
			refusedWith(await gate(repo, { forbidden: env }), [LINE["tool-configs"] ?? ""]);
			expect(uncounted(shown(await gate(repo, { names: true, forbidden: env })))).toEqual([
				`${LINE["tool-configs"]}: ${name} (file)`,
			]);
		},
	);

	it("refuses a .env.test in the root whose NODE_OPTIONS a runner config with its envDir at the root would hand a test's child node, under tool-configs, never reading it, beside what refs-modules refuses in the tree with it or without it", async () => {
		const files = { ...envDirRoot, ".env.test": `NODE_OPTIONS=--import=./${root}src/index.ts\n` };
		const repo = fixture({ files });
		refusedWith(await gate(repo, { forbidden: env }), [
			LINE["refs-modules"] ?? "",
			LINE["tool-configs"] ?? "",
		]);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden: env })))).toEqual([
			envDirModules,
			`${LINE["tool-configs"]}: .env.test (file)`,
		]);
		refusedWith(await gate(fixture({ files: envDirRoot }), { forbidden: env }), [
			LINE["refs-modules"] ?? "",
		]);
	});

	it("passes the root's .env.live.example at its reviewed bytes, opened once to hash them, and refuses it with any other content as unsupported", async () => {
		const run = await gate(fixture({ files: { [EXAMPLE]: example } }));
		passed(run);
		expect(run.opens.filter(env)).toEqual([EXAMPLE]);
		for (const other of [`${example}NODE_OPTIONS=\n`, "X=\n", ""]) {
			const repo = fixture({ files: { ...envDirRoot, [EXAMPLE]: other } });
			refusedWith(await gate(repo), [LINE["refs-modules"] ?? "", LINE["tool-configs"] ?? ""]);
			expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
				envDirModules,
				`${LINE["tool-configs"]}: ${EXAMPLE} (unsupported)`,
			]);
		}
	});

	it("the same trees through a copy whose reviewed hash is another or whose reviewed name is another, which refuse the reviewed example, and one whose file rule leaves the root out, which lets each through", async () => {
		const reviewed = fixture({ files: { [EXAMPLE]: example } });
		const hashed = await copyWith([
			{ file: "tools/verify/lib/listing.ts", from: REVIEWED_ENV.sha256, to: "0".repeat(64) },
		]);
		expect(uncounted(shown(await gate(reviewed, { names: true, library: hashed })))).toEqual([
			`${LINE["tool-configs"]}: ${EXAMPLE} (unsupported)`,
		]);
		const renamed = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: `name: "${EXAMPLE}",`,
				to: 'name: ".env.other",',
			},
		]);
		const run = await gate(reviewed, { names: true, forbidden: env, library: renamed });
		expect(uncounted(shown(run))).toEqual([`${LINE["tool-configs"]}: ${EXAMPLE} (file)`]);
		const below = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "return ENV_FILE(name) || (cut >= 0 && POSTCSS_CONFIG(name));",
				to: "return cut >= 0 && (POSTCSS_CONFIG(name) || ENV_FILE(name));",
			},
		]);
		for (const name of rootEnvNames) {
			const repo = fixture({ files: { [name]: "VITE_X=1\n" } });
			passed(await gate(repo, { forbidden: env, library: below }));
		}
		const changed = fixture({ files: { ...envDirRoot, [EXAMPLE]: "X=\n" } });
		refusedWith(await gate(changed, { forbidden: env, library: below }), [
			LINE["refs-modules"] ?? "",
		]);
	});

	// Vite's PostCSS search takes a config from a package.json's postcss field too, which refs-config
	// refuses in the root and below it whatever FIELD_SHAPES and ROOT_FIELDS hold, its key as JSON
	// decodes it.
	const postcssField = { postcss: { plugins: { "./gen/p.cjs": {} } } };
	const fieldManifests = {
		"e2e/package.json": `${JSON.stringify({ name: "e2e", ...postcssField })}\n`,
		"a/b/c/package.json": `{ "name": "c", "post${String.fromCharCode(92)}u0063ss": { "plugins": {} } }\n`,
		"docs/upper/PACKAGE.JSON": `${JSON.stringify({ name: "upper", ...postcssField })}\n`,
	};
	const fieldsNamed = `${LINE["refs-config"]}: a/b/c/package.json (unsupported), docs/upper/PACKAGE.JSON (unsupported), e2e/package.json (unsupported)`;
	const takesPostcss = {
		file: "tools/verify/lib/references.ts",
		from: '\t["publishConfig", publishConfig],\n',
		to: '\t["publishConfig", publishConfig],\n\t["postcss", () => true],\n',
	};
	const rootTakesPostcss = {
		file: "tools/verify/lib/references.ts",
		from: 'const ROOT_FIELDS = new Set(["packageManager", "devEngines"]);',
		to: 'const ROOT_FIELDS = new Set(["packageManager", "devEngines", "postcss"]);',
	};
	const noPostcssRule = {
		file: "tools/verify/lib/references.ts",
		from: 'field === "postcss"',
		to: 'field === "never"',
	};

	it("refuses a package.json with a postcss field in a folder no row holds, nested, by an escaped key or in another case, under refs-config alone, and still in a copy whose manifest fields take postcss", async () => {
		const repo = fixture({ files: fieldManifests });
		refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([fieldsNamed]);
		const fields = await copyWith([takesPostcss]);
		expect(uncounted(shown(await gate(repo, { names: true, library: fields })))).toEqual([
			fieldsNamed,
		]);
	});

	it("the same manifests through a copy whose manifest fields take postcss and that has no postcss rule", async () => {
		const copy = await copyWith([takesPostcss, noPostcssRule]);
		passed(await gate(fixture({ files: fieldManifests }), { library: copy }));
	});

	it("refuses a postcss field in the root's package.json, by its name or an escaped key, under refs-config alone, still through a copy whose manifest fields and root fields take postcss, and passes it through one that has no postcss rule too", async () => {
		const own = {
			name: "fixture",
			private: true,
			type: "module",
			packageManager: ownPackageManager,
			scripts: ROOT_SCRIPTS,
		};
		const escaped = `${JSON.stringify(own).slice(0, -1)}, "post${String.fromCharCode(92)}u0063ss": { "plugins": {} } }\n`;
		const manifests = [`${JSON.stringify({ ...own, ...postcssField })}\n`, escaped];
		const fields = await copyWith([takesPostcss, rootTakesPostcss]);
		const unruled = await copyWith([takesPostcss, rootTakesPostcss, noPostcssRule]);
		for (const manifest of manifests) {
			const repo = fixture({ files: { "package.json": manifest } });
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
			for (const library of [REAL, fields]) {
				expect(uncounted(shown(await gate(repo, { names: true, library })))).toEqual([
					`${LINE["refs-config"]}: package.json (unsupported)`,
				]);
			}
			passed(await gate(repo, { library: unruled }));
		}
	});

	// Vitest runs each folder a runner config's test.projects names as a project rooted there, with a
	// runner config of its own or none, and Vite's PostCSS search starts from the folder css.postcss
	// names. scan-vitest walks test.projects' globs for runner configs, and the runner config reader
	// holds css.postcss to the config's folder; the file rule refuses each listed PostCSS config and
	// .env file there, as anywhere below the root.
	const pluginInRoot = (up: string): string =>
		`${JSON.stringify({ plugins: { [`${up}${root}src/index.ts`]: {} } })}\n`;
	const projectsOf = (...entries: readonly string[]): string =>
		keepsFactory(`projects: ${JSON.stringify(entries)}`);
	const e2eProject = {
		"packages/a/vitest.config.ts": projectsOf("../../e2e"),
		"e2e/app.test.ts": 'import "./app.css";\n',
		"e2e/app.css": "a { color: red; }\n",
	};
	const postcssSub = {
		"packages/a/vitest.config.ts": projectsOf("../../e2e/vitest.config.ts"),
		"e2e/vitest.config.ts": 'export default { css: { postcss: "./sub" } };\n',
		"e2e/app.test.ts": "export {};\n",
	};
	const inProject = (rel: string): boolean => /^e2e\/(?:sub\/)?\.(?:postcssrc|env)/.test(rel);
	const projectTrees: readonly (readonly [string, Fixture, string])[] = [
		[
			"a .postcssrc.json naming the allowed root in a project folder without a runner config",
			{ files: { ...e2eProject, "e2e/.postcssrc.json": pluginInRoot("../") } },
			"e2e/.postcssrc.json (file)",
		],
		[
			"an .env in that folder",
			{ files: { ...e2eProject, "e2e/.env": "VITE_X=1\n" } },
			"e2e/.env (file)",
		],
		[
			"a .postcssrc.json naming the allowed root in the folder a project config's css.postcss names",
			{ files: { ...postcssSub, "e2e/sub/.postcssrc.json": pluginInRoot("../../") } },
			"e2e/sub/.postcssrc.json (file)",
		],
	];

	it("refuses a PostCSS config naming the allowed root, or an .env file, in a folder a runner config's test.projects names that holds no runner config, and a PostCSS config in the folder a project config's css.postcss names, under tool-configs alone by the file rule, never reading one", async () => {
		for (const [label, tree, named] of projectTrees) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inProject });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["tool-configs"]]]);
			refusedWith(run, [LINE["tool-configs"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inProject }))[0] ?? "";
			expect([label, line]).toEqual([label, `${shown(run)[0]}: ${named}`]);
		}
	});

	it("the same trees through a copy without the file rule", async () => {
		const library = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: "viteFiles(paths)", to: "viteFiles([])" },
		]);
		for (const [label, tree] of projectTrees) {
			const run = await gate(fixture(tree), { forbidden: inProject, library });
			expect([label, shown(run)]).toEqual([label, [expect.stringMatching(/^reserved check: /)]]);
		}
	});

	it("refuses the same files beside a listed runner config in the project folder, or beside the project config, and a test there that imports the allowed root, and passes the trees without them, with css.postcss an inline config, and a config that assigns through an array type or a destructuring", async () => {
		const refusedTrees: readonly (readonly [string, Fixture, readonly string[]])[] = [
			[
				"a listed runner config in the project folder",
				{
					files: {
						...e2eProject,
						"e2e/vitest.config.ts": "export default {};\n",
						"e2e/.postcssrc.json": pluginInRoot("../"),
						"e2e/.env": "VITE_X=1\n",
					},
				},
				[`${LINE["tool-configs"]}: e2e/.env (file), e2e/.postcssrc.json (file)`],
			],
			[
				"the PostCSS config beside the project config",
				{ files: { ...postcssSub, "e2e/.postcssrc.json": pluginInRoot("../") } },
				[`${LINE["tool-configs"]}: e2e/.postcssrc.json (file)`],
			],
		];
		for (const [label, tree, lines] of refusedTrees) {
			const run = await gate(fixture(tree), { names: true, forbidden: inProject });
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
		}
		const direct = { ...e2eProject, "e2e/app.test.ts": `import "../${root}src/index.ts";\n` };
		refusedWith(await gate(fixture({ files: direct })), [
			LINE.G6 ?? "",
			LINE["refs-modules"] ?? "",
		]);
		passed(await gate(fixture({ files: e2eProject })));
		passed(await gate(fixture({ files: postcssSub })));
		const inline = { "e2e/vitest.config.ts": "export default { css: { postcss: {} } };\n" };
		passed(await gate(fixture({ files: { ...postcssSub, ...inline } })));
		const typed = keepsFactory(
			"name: first, sequence: { seed: dirs.length }",
			"",
			'const dirs: string[] = [];\nconst [first] = ["x"];\n',
		);
		passed(await gate(fixture({ files: { "packages/a/vitest.config.ts": typed } })));
	});

	// Each config here names e2e as a project or as css.postcss's folder in a form no reader of a
	// config's text places: a glob, a computed value, a spread, a key set where no reader sees it, a
	// mutation, a pattern's or a loop's target, a class field, Object's values or an alias. The file
	// rule refuses the PostCSS config naming the allowed root and the .env file in e2e all the same,
	// and the runner config reader refuses the config too where the third item is true, a form it
	// doesn't follow.
	// A config built as `config`, then changed by `statements` before its default export, which the
	// runner config reader no longer counts as the shared factory's.
	const configThen = (statements: string, test = "projects: []"): string =>
		keepsFactory(
			test,
			"",
			(value) => `const config = ${value};\n${statements}export default config;\n`,
		);
	const valueForms: readonly (readonly [string, string, boolean?])[] = [
		["a glob", projectsOf("../../e2e*")],
		["a brace list", projectsOf("../../{e2e,docs}")],
		["a name", keepsFactory("projects: dirs", "", 'const dirs = ["../../e2e"];\n'), true],
		["a spread", keepsFactory("projects: [...dirs]", "", 'const dirs = ["../../e2e"];\n'), true],
		["a joined string", keepsFactory('projects: ["../../" + "e2e"]'), true],
		[
			"a template with a substitution",
			keepsFactory(
				// biome-ignore lint/suspicious/noTemplateCurlyInString: the config's own template.
				"projects: [`${up}/e2e`]",
				"",
				'const up = "../..";\n',
			),
			true,
		],
		["a shorthand", keepsFactory("projects", "", 'const projects = ["../../e2e"];\n'), true],
		[
			"a computed key",
			keepsFactory('[key]: ["../../e2e"]', "", 'const key = ["proj", "ects"].join("");\n'),
			true,
		],
		[
			"css.postcss by a name",
			keepsFactory("", "css: { postcss: dir }, ", 'const dir = "../../e2e";\n'),
			true,
		],
		[
			"css.postcss set through Reflect",
			keepsFactory(
				"",
				"css, ",
				'const css = {};\nReflect.set(css, ["post", "css"].join(""), "../../e2e");\n',
			),
			true,
		],
		["a push", configThen('config.test.projects.push("../../e2e");\n'), true],
		[
			"an index assignment",
			configThen('config.test.projects[0] = "../../e2e";\n', 'projects: ["./src"]'),
			true,
		],
		["a splice", configThen('config.test.projects.splice(0, 0, "../../e2e");\n'), true],
		[
			"Object.assign onto the array",
			configThen('Object.assign(config.test.projects, ["../../e2e"]);\n'),
			true,
		],
		[
			"a push through Object.values",
			configThen('for (const list of Object.values(config.test)) list.push("../../e2e");\n'),
			true,
		],
		// The four forms that set test itself keep the factory out, as its config keeps base.test whole:
		// refs-modules refuses each config for that too.
		[
			"an array destructuring's target",
			'const test = {};\n[test.projects] = [["../../e2e"]];\nexport default { test };\n',
			true,
		],
		[
			"an object destructuring's target",
			'const test = {};\n({ dirs: test.projects } = { dirs: ["../../e2e"] });\nexport default { test };\n',
			true,
		],
		[
			"a for-of's target",
			'const test = {};\nfor (test.projects of [["../../e2e"]]);\nexport default { test };\n',
			true,
		],
		[
			"a class field",
			'class T {\n\tprojects = ["../../e2e"];\n}\nexport default { test: new T() };\n',
			true,
		],
		[
			"css.postcss as an array destructuring's target",
			keepsFactory("", "css, ", 'const css = {};\n[css.postcss] = ["../../e2e"];\n'),
			true,
		],
		[
			"css.postcss as a class field",
			keepsFactory("", "css: new C(), ", 'class C {\n\tpostcss = "../../e2e";\n}\n'),
			true,
		],
		[
			"an alias of the array",
			configThen('const dirs = config.test.projects;\ndirs.push("../../e2e");\n'),
			true,
		],
	];
	const e2eFiles = { "e2e/.postcssrc.json": pluginInRoot("../"), "e2e/.env": "VITE_X=1\n" };

	it("refuses a listed PostCSS config naming the allowed root and an .env file in the folder a runner config names, however it sets test.projects or css.postcss, under tool-configs by the file rule, never reading either, and the config under refs-modules too where its reader doesn't follow the form", async () => {
		for (const [label, config, unread] of valueForms) {
			const files = { ...e2eProject, "packages/a/vitest.config.ts": config, ...e2eFiles };
			const run = await gate(fixture({ files }), { names: true, forbidden: inProject });
			const refused =
				unread === true
					? [`${LINE["refs-modules"]}: packages/a/vitest.config.ts (unsupported)`]
					: [];
			expect([label, uncounted(shown(run)), run.refused]).toEqual([
				label,
				[...refused, `${LINE["tool-configs"]}: e2e/.env (file), e2e/.postcssrc.json (file)`],
				[],
			]);
		}
	});

	it("refuses a runner config whose test.projects or css.postcss leaves the checkout as a literal, under refs-modules alone, as before", async () => {
		const outside = [projectsOf("../../.."), keepsFactory("", 'css: { postcss: "../../.." }, ')];
		for (const config of outside) {
			const files = { ...e2eProject, "packages/a/vitest.config.ts": config };
			expect(uncounted(shown(await gate(fixture({ files }), { names: true })))).toEqual([
				`${LINE["refs-modules"]}: packages/a/vitest.config.ts (outside)`,
			]);
		}
	});

	it("refuses an ignored runner config in a folder a runner config's test.projects names under scan-vitest, as a leftover, never reading it, and passes it listed", async () => {
		const config = { "e2e/vitest.config.ts": "export default {};\n" };
		const forbidden = (rel: string): boolean => Object.hasOwn(config, rel);
		const repo = fixture({ files: e2eProject, ignored: config });
		refusedWith(
			await gate(repo, { forbidden }),
			[LINE["scan-vitest"] ?? ""],
			["e2e/vitest.config.ts"],
		);
		expect(uncounted(shown(await gate(repo, { names: true, forbidden })))).toEqual([
			`${LINE["scan-vitest"]}: e2e/vitest.config.ts (unlisted)`,
		]);
		passed(await gate(fixture({ files: { ...e2eProject, ...config } })));
	});

	// The runner config reader refuses a root or test.root key, and an envDir outside the config's
	// folder, whatever the folder they name holds; the file rule refuses a PostCSS config or .env
	// file there all the same.
	it("refuses a runner config whose root, test.root or envDir names a folder with no runner config under refs-modules, and a .postcssrc.json or .env there under tool-configs, never reading either", async () => {
		const configs = [
			["root", keepsFactory("", 'root: "../../e2e", ')],
			["test.root", keepsFactory('root: "../../e2e"')],
			["envDir", keepsFactory("", 'envDir: "../../e2e", ')],
		] as const;
		const held = [
			["e2e/.postcssrc.json", pluginInRoot("../")],
			["e2e/.env", "VITE_X=1\n"],
		] as const;
		const lines = [LINE["refs-modules"] ?? "", LINE["tool-configs"] ?? ""];
		for (const [key, config] of configs) {
			for (const [file, text] of held) {
				const repo = fixture({ files: { "packages/a/vitest.config.ts": config, [file]: text } });
				const run = await gate(repo, { forbidden: inProject });
				expect([key, file, uncounted(shown(run))]).toEqual([key, file, lines]);
				refusedWith(run, lines);
				const named = uncounted(shown(await gate(repo, { names: true, forbidden: inProject })));
				expect([key, file, named]).toEqual([
					key,
					file,
					[
						`${LINE["refs-modules"]}: packages/a/vitest.config.ts (unsupported)`,
						`${LINE["tool-configs"]}: ${file} (file)`,
					],
				]);
			}
		}
	});

	// A test.projects entry may name a file, which Vitest takes as a project config only by its
	// config names, throwing for any other. scan-vitest refuses a file an entry names whose name isn't
	// one of the runner config names it reads, vitest.e2e.config.ts among them, which Vitest takes too,
	// and the file rule leaves what scan-vitest counts to it.
	it("refuses a PostCSS config or .env file a runner config's test.projects names as a file under scan-vitest, as no runner config, never opening it, and a project config named vitest.e2e.config.ts too, beside a PostCSS config in the folder its css.postcss names, which the file rule refuses", async () => {
		const files: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
			["../../e2e/.postcssrc.json", { "e2e/.postcssrc.json": pluginInRoot("../") }],
			["../../e2e/.env", { "e2e/.env": "VITE_X=1\n" }],
		];
		for (const [entry, named] of files) {
			const config = { "packages/a/vitest.config.ts": projectsOf(entry) };
			const repo = fixture({ files: { ...e2eProject, ...config, ...named } });
			const run = await gate(repo, { names: true, forbidden: inProject });
			expect([entry, uncounted(shown(run)), run.refused]).toEqual([
				entry,
				[`${LINE["scan-vitest"]}: ${Object.keys(named)[0]} (unsupported)`],
				[],
			]);
		}
		const e2eConfig = {
			...e2eProject,
			"packages/a/vitest.config.ts": projectsOf("../../e2e/vitest.e2e.config.ts"),
			"e2e/vitest.e2e.config.ts": 'export default { css: { postcss: "./sub" } };\n',
		};
		const sub = { "e2e/sub/.postcssrc.json": pluginInRoot("../../") };
		const run = await gate(fixture({ files: { ...e2eConfig, ...sub } }), {
			names: true,
			forbidden: inProject,
		});
		const projectConfig = `${LINE["scan-vitest"]}: e2e/vitest.e2e.config.ts (unsupported)`;
		expect(uncounted(shown(run))).toEqual([
			projectConfig,
			`${LINE["tool-configs"]}: e2e/sub/.postcssrc.json (file)`,
		]);
		const alone = fixture({ files: e2eConfig });
		refusedWith(await gate(alone), [LINE["scan-vitest"] ?? ""]);
		expect(uncounted(shown(await gate(alone, { names: true })))).toEqual([projectConfig]);
	});

	// A config whose interface holds a projects key: a type, which the runner config reader skips.
	const typedProjects = keepsFactory("", "", "interface Shared {\n\tprojects: string[];\n}\n\n");
	// Plain runner configs that keep the shared factory, which the runner config reader follows, so
	// each passes.
	const plainConfigs: readonly (readonly [string, string])[] = [
		[
			"with an empty projects list and an inline PostCSS config",
			keepsFactory("projects: []", "css: { postcss: {} }, "),
		],
		[
			"with a function config that spreads a base's settings, as the spike configs do",
			keepsFactory(
				"fileParallelism: false",
				"",
				(value) => `export default function config() {\n\treturn ${value};\n}\n`,
			),
		],
		['whose test.name is "projects"', keepsFactory('name: "projects"')],
		["that types an object with a projects key", typedProjects],
	];

	it.each(plainConfigs)("passes a plain runner config %s", async (_label, config) => {
		const files = { ...e2eProject, "packages/a/vitest.config.ts": config };
		passed(await gate(fixture({ files })));
	});

	it("refuses the plain runner config that types an object with a projects key through a copy that reads types", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/imports.ts",
				from: "const types = typePositions(tokens);",
				to: "const types = new Uint8Array(tokens.length);",
			},
		]);
		const files = { ...e2eProject, "packages/a/vitest.config.ts": typedProjects };
		const run = await gate(fixture({ files }), { names: true, library: copy });
		expect(uncounted(shown(run))).toEqual([
			`${LINE["refs-modules"]}: packages/a/vitest.config.ts (unsupported)`,
		]);
	});

	// Plain runner configs that keep the shared factory, which the runner config reader refuses all the
	// same, fail-closed, each for the purpose its third item names: a value it holds to the config's
	// folder that leaves it, a key it doesn't take, or a form it doesn't follow. Where the reader follows
	// a nearby form, the fourth item holds it, and that config passes.
	type Refusal =
		| "a value that leaves the config's folder"
		| "a key it doesn't take"
		| "a form it doesn't follow";
	const unreadConfigs: readonly (readonly [string, string, Refusal?, string?])[] = [
		[
			"with both keys as literals",
			keepsFactory('projects: ["../../e2e"]', 'css: { postcss: "../../e2e" }, '),
			"a value that leaves the config's folder",
			keepsFactory('projects: ["../../e2e"]', 'css: { postcss: "./src" }, '),
		],
		[
			"with JSON.stringify given a value, alone or with a null replacer",
			keepsFactory(
				"",
				'define: { A: JSON.stringify("a"), B: JSON.stringify({ b: 1 }, null, 2) }, ',
			),
			"a key it doesn't take",
			keepsFactory('provide: { A: JSON.stringify("a"), B: JSON.stringify({ b: 1 }, null, 2) }'),
		],
		[
			"with members by a string or a number, and a for-of head's array",
			keepsFactory(
				"name: names.join()",
				"",
				'const env = { HOME: "x" };\nconst names = ["a"];\nfor (const name of ["b", "c"]) names.push(name);\nnames[0] = env["HOME"];\n',
			),
			"a form it doesn't follow",
			keepsFactory(
				"name: names.join()",
				"",
				'const env = { HOME: "x" };\nconst names = ["a"];\nfor (const name of ["b", "c"]) names.push(name);\nnames["0"] = env["HOME"];\n',
			),
		],
		[
			"that imports the postcss package and sets an inline css.postcss",
			keepsFactory(
				"",
				"css: { postcss: { plugins: [postcss.plugin] } }, ",
				'import postcss from "postcss";\n\n',
			),
			"a form it doesn't follow",
			keepsFactory("", "css: { postcss: { plugins: [] } }, "),
		],
		[
			"that reads process.env[name]",
			keepsFactory('env: { E2E_PORT: process.env[name] ?? "" }', "", 'const name = "E2E_PORT";\n'),
			"a key it doesn't take",
			keepsFactory('name: process.env[name] ?? ""', "", 'const name = "E2E_PORT";\n'),
		],
		[
			"that sets config.test.projects as a member",
			configThen('config.test.projects = ["../../e2e"];\n', ""),
			"a form it doesn't follow",
			keepsFactory('projects: ["../../e2e"]'),
		],
		[
			"that looks a project up in a Record",
			keepsFactory(
				"projects: [dirs[key]]",
				"",
				'const dirs: Record<string, string> = { e2e: "../../e2e" };\nconst key = "e2e";\n',
			),
			"a form it doesn't follow",
			keepsFactory(
				"name: dirs[key]",
				"",
				'const dirs: Record<string, string> = { e2e: "../../e2e" };\nconst key = "e2e";\n',
			),
		],
	];

	it.each(
		unreadConfigs.map(([label, config, purpose]) => [
			label,
			purpose === undefined ? "" : `: ${purpose}`,
			config,
		]),
	)(
		"refuses a plain runner config %s under refs-modules alone, as the runner config reader does%s",
		async (_label, _purpose, config) => {
			const files = { ...e2eProject, "packages/a/vitest.config.ts": config };
			const repo = fixture({ files });
			refusedWith(await gate(repo), [LINE["refs-modules"] ?? ""]);
			expect(uncounted(shown(await gate(repo, { names: true })))).toEqual([
				`${LINE["refs-modules"]}: packages/a/vitest.config.ts (unsupported)`,
			]);
		},
	);

	it.each(
		unreadConfigs.flatMap(([label, , , nearby]) => (nearby === undefined ? [] : [[label, nearby]])),
	)(
		"passes the nearby form the runner config reader follows beside a plain runner config %s",
		async (_label, nearby) => {
			passed(
				await gate(fixture({ files: { ...e2eProject, "packages/a/vitest.config.ts": nearby } })),
			);
		},
	);

	// A folder a runner config's test.projects names with no runner config of its own isn't a runner
	// place, so scan-biome, which scans it, counts what lies there.
	it("refuses a node_modules folder and a Babel config in a folder a runner config's test.projects names that holds no runner config under scan-biome alone", async () => {
		const tree: Fixture = {
			files: e2eProject,
			ignored: { ...installed("e2e/node_modules", "vite"), "e2e/.babelrc": "{}\n" },
		};
		const forbidden = (rel: string): boolean => inModules(rel) || rel === "e2e/.babelrc";
		const named = "e2e/.babelrc (file), e2e/node_modules (dir)";
		expect(uncounted(shown(await gate(fixture(tree), { names: true, forbidden })))).toEqual([
			`${LINE["scan-biome"]}: ${named}`,
		]);
	});

	// Vite's transform takes compiler options from the tsconfig nearest a file; a package folder's own
	// is the tool-configs check's.
	it("refuses an ignored tsconfig.json below a package folder under scan-vitest alone, never reading it", async () => {
		const nested = (rel: string): boolean => rel === "packages/a/src/tsconfig.json";
		const repo = fixture({ ignored: { "packages/a/src/tsconfig.json": "{}\n" } });
		const run = await gate(repo, { forbidden: nested });
		refusedWith(run, [LINE["scan-vitest"] ?? ""], ["packages/a/src/tsconfig.json"]);
		const named = shown(await gate(repo, { names: true, forbidden: nested }))[0] ?? "";
		expect(named.endsWith(": packages/a/src/tsconfig.json (unlisted)")).toBe(true);
	});

	it("refuses an entry in the root or a package folder named for a command started there with an extension cmd.exe runs, tracked or not and in any case, never reading a .cmd or .exe entry", async () => {
		const scripts = '{ "name": "a", "scripts": { "test": "vitest run && tsc -b" } }\n';
		const shadow = (rel: string): boolean => /\.(?:cmd|exe)$/i.test(rel);
		const cases: readonly (readonly [string, Fixture, string])[] = [
			[
				"a tracked vitest.cmd",
				{ files: { "packages/a/package.json": scripts, "packages/a/vitest.cmd": "@echo off\n" } },
				"packages/a/vitest.cmd (file)",
			],
			[
				"an untracked vitest.cmd",
				{
					files: { "packages/a/package.json": scripts },
					untracked: { "packages/a/vitest.cmd": "@echo off\n" },
				},
				"packages/a/vitest.cmd (file)",
			],
			[
				"an ignored tsc.exe",
				{ files: { "packages/a/package.json": scripts }, ignored: { "packages/a/tsc.exe": "" } },
				"packages/a/tsc.exe (file)",
			],
			["node.js at the root", { files: { "node.js": "" } }, "node.js (file)"],
			[
				"NPX.CMD in mixed case",
				{ files: { "packages/a/NpX.CmD": "" } },
				"packages/a/NpX.CmD (file)",
			],
			["a git.bat folder", { files: { "git.bat/x.txt": "" } }, "git.bat (dir)"],
		];
		for (const [label, tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: shadow });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["command-shadows"]]]);
			refusedWith(run, [LINE["command-shadows"] ?? ""]);
			expect([label, run.opens.filter(shadow)]).toEqual([label, []]);
			const line = shown(await gate(repo, { names: true, forbidden: shadow }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
		}
	});

	// This test's own lists, never the gate's: an entry the gate's lists leave out fails its row.
	const extensions = "com exe bat cmd vbs vbe js jse wsf wsh msc cpl".split(" ");
	const commands = ["node", "pnpm", "pnpx", "npm", "npx", "corepack", "git"];

	// A planted entry refused by the command-name check alone, never opened, and named with its kind.
	async function shadowRefused(file: string, opened = false): Promise<void> {
		const shadow = (rel: string): boolean => rel === file && !opened;
		const repo = fixture({ files: { [file]: "" } });
		refusedWith(await gate(repo, { forbidden: shadow }), [LINE["command-shadows"] ?? ""]);
		const named = await gate(repo, { names: true, forbidden: shadow });
		expect(uncounted(shown(named))).toEqual([`${LINE["command-shadows"]}: ${file} (file)`]);
	}

	it.each(extensions)(
		"refuses a command file of each extension cmd.exe runs, in the root: npm.%s",
		async (extension) => {
			// A .js entry is a module, which the module checks read.
			await shadowRefused(`npm.${extension}`, extension === "js");
		},
	);

	it.each(commands)(
		"refuses a command file named for each command a gated route starts, in a package folder: %s.exe",
		async (command) => {
			await shadowRefused(`packages/a/${command}.exe`);
		},
	);

	const toolBat = {
		files: {
			"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts: { test: "tool.bat run" } })}\n`,
			"packages/a/tool.bat": "@echo off\r\n",
		},
	};
	const batNamed = `${LINE["command-shadows"]}: packages/a/package.json (unsupported)`;

	it("refuses an entry named exactly for a script word that ends in an extension", async () => {
		const shadow = (rel: string): boolean => rel === "packages/a/tool.bat";
		const repo = fixture(toolBat);
		refusedWith(await gate(repo, { forbidden: shadow }), [LINE["command-shadows"] ?? ""]);
		const named = await gate(repo, { names: true, forbidden: shadow });
		expect(uncounted(shown(named))).toEqual([`${batNamed}, packages/a/tool.bat (file)`]);
	});

	it("lets npm.com and corepack.exe through once the gate's lists leave them out", async () => {
		const runnable = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'const RUNNABLE = "com exe',
				to: 'const RUNNABLE = "exe',
			},
		]);
		passed(await gate(fixture({ files: { "npm.com": "" } }), { library: runnable }));
		const started = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: '"npx", "corepack", "git"', to: '"npx", "git"' },
		]);
		passed(await gate(fixture({ files: { "packages/a/corepack.exe": "" } }), { library: started }));
	});

	it("names no entry for a script word that ends in an extension once the word itself is left out", async () => {
		const copy = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: "? [word] : []),", to: "? [] : [])," },
		]);
		const named = await gate(fixture(toolBat), { names: true, library: copy });
		expect(uncounted(shown(named))).toEqual([batNamed]);
	});

	// pnpm puts the node_modules/.bin of a script's package folder and of each folder above it first
	// on that script's PATH, so a listed file there runs in place of the command.
	const inNodeModules = (rel: string): boolean => /(?:^|\/)node_modules\//i.test(rel);
	const binManifest = (name: string, test: string): string =>
		`${JSON.stringify({ name, private: true, scripts: { test } })}\n`;
	const packageBin: Fixture = {
		files: {
			"packages/a/package.json": binManifest("a", "vitest run"),
			"packages/a/node_modules/.bin/vitest": "#!/bin/sh\n",
			"packages/a/node_modules/.bin/vitest.cmd": "@echo off\r\n",
		},
	};

	it("refuses a listed path in a node_modules folder of the root or a package folder, tracked or not and in any case, never reading it", async () => {
		const cases: readonly (readonly [string, Fixture, string])[] = [
			[
				"a package's .bin entries named for vitest",
				packageBin,
				"packages/a/node_modules/.bin/vitest (file), packages/a/node_modules/.bin/vitest.cmd (file)",
			],
			[
				"the root's .bin entry named for node",
				{
					files: {
						"package.json": rootManifest({ test: "node a.js" }),
						"a.js": "export {};\n",
						"node_modules/.bin/node.cmd": "@echo off\r\n",
					},
				},
				"node_modules/.bin/node.cmd (file)",
			],
			[
				"an untracked tsc.cmd in the root's node_modules spelled in another case",
				{
					files: { "packages/a/package.json": binManifest("a", "tsc -b") },
					untracked: { "Node_Modules/.bin/tsc.cmd": "@echo off\r\n" },
				},
				"Node_Modules/.bin/tsc.cmd (file)",
			],
		];
		for (const [label, tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: inNodeModules });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["command-shadows"]]]);
			refusedWith(run, [LINE["command-shadows"] ?? ""]);
			const line = shown(await gate(repo, { names: true, forbidden: inNodeModules }))[0] ?? "";
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
		}
	});

	// The tree rules refuse a path that names a reserved word outside the allowed roots, and pass one
	// in an allowed root: the command-name check counts either, since a linked package's own folder is
	// where ordinary code resolves a package from. scan-biome refuses the node_modules folder outside
	// the allowed roots too.
	const reservedBin = `tools/x-${w}/node_modules/.bin/vitest.cmd`;
	const reservedModules = `${LINE["scan-biome"]}: ${scrub(`tools/x-${w}/node_modules`)} (dir)`;
	const heldBin = `${root}node_modules/.bin/vitest.cmd`;
	const ownBin = "packages/a/node_modules/.bin/vitest.cmd";
	const binTrees = (): readonly [TempRepo, TempRepo] => [
		fixture({ files: { ...NO_EMIT, [reservedBin]: "@echo off\r\n" } }),
		fixture({ files: { [heldBin]: "@echo off\r\n", [ownBin]: "@echo off\r\n" } }),
	];
	const shadowsCounted = (count: number): string =>
		`reserved tripwire: ${count} ${(LINE["command-shadows"] ?? "").replace("reserved tripwire: ", "")}`;

	it("counts a listed node_modules path below a reserved-word folder, beside the tree rules, and one in the allowed root", async () => {
		const [named, held] = binTrees();
		refusedWith(await gate(named, { forbidden: inNodeModules }), [
			LINE.G1 ?? "",
			LINE["scan-biome"] ?? "",
			LINE["command-shadows"] ?? "",
		]);
		const listed = await gate(named, { names: true, forbidden: inNodeModules });
		expect(uncounted(shown(listed))).toEqual([
			`${LINE.G1}: ${scrub(reservedBin)}`,
			reservedModules,
			`${LINE["command-shadows"]}: ${scrub(reservedBin)} (file)`,
		]);
		const run = await gate(held, { forbidden: inNodeModules });
		refusedWith(run, [LINE["command-shadows"] ?? ""]);
		expect(shown(run)[0]).toBe(shadowsCounted(2));
	});

	it("leaves one below a reserved-word folder to the tree rules, and counts none in the allowed root, once reserved paths are left out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "if (installed)",
				to: "if (installed && !reserved(rel))",
			},
		]);
		const [named, held] = binTrees();
		const run = await gate(named, { library: copy, forbidden: inNodeModules });
		expect(uncounted(shown(run))).toEqual([LINE.G1, LINE["scan-biome"]]);
		const own = await gate(held, { names: true, library: copy, forbidden: inNodeModules });
		expect(shown(own)[0]).toBe(`${shadowsCounted(1)}: ${ownBin} (file)`);
	});

	it("lets a package's .bin entry named for vitest through once node_modules paths aren't refused", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'anyCase(part) === "node_modules"',
				to: "false",
			},
		]);
		passed(await gate(fixture(packageBin), { library: copy, forbidden: inNodeModules }));
	});

	it("refuses a vitest.cmd beside a script whose first word cmd.exe ends at U+0085 or U+180E, which a copy that ends it at a JavaScript blank alone misses", async () => {
		const shadow = (rel: string): boolean => /\.cmd$/i.test(rel);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "const CMD_BLANK = /[\\s\\u0085\\u180e]/u;",
				to: "const CMD_BLANK = /\\s/u;",
			},
		]);
		for (const test of ["vitest\u0085run", "vitest\u180erun"]) {
			const repo = fixture({
				files: {
					"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`,
					"packages/a/vitest.cmd": "@echo off\n",
				},
			});
			// No script may hold either character, so two checks refuse the manifest itself too.
			const held = "packages/a/package.json (unsupported)";
			const lines = (shadows: string): string[] => [
				`${LINE["refs-config"]}: ${held}`,
				`${LINE["command-shadows"]}: ${shadows}`,
			];
			const run = await gate(repo, { names: true, forbidden: shadow });
			const both = lines(`${held}, packages/a/vitest.cmd (file)`);
			expect([test, uncounted(shown(run))]).toEqual([test, both]);
			const missed = await gate(repo, { names: true, forbidden: shadow, library: copy });
			expect([test, uncounted(shown(missed))]).toEqual([test, lines(held)]);
		}
	});

	it("refuses a vitest.cmd beside a script whose first word cmd.exe ends at <, > or a comma, or reads past a leading redirection, @ or a caret", async () => {
		const manifest = (test: string): string =>
			`${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
		const shadow = (rel: string): boolean => /\.cmd$/i.test(rel);
		// Each script is one the command-name check doesn't follow, which refuses the manifest too.
		for (const test of [
			"vitest>out.log",
			">out.log vitest run",
			"2> err.txt vitest run",
			">>out.log vitest run",
			"vitest<in.txt",
			"vitest,run",
			"@vitest run",
			"vi^test run",
			"tsc -b && 2>&1 vitest run",
		]) {
			const files = {
				"packages/a/package.json": manifest(test),
				"packages/a/vitest.cmd": "@echo off\n",
			};
			const repo = fixture({ files });
			const run = await gate(repo, { forbidden: shadow });
			// A character a script may not hold, as the reference check reads one (a redirection's < or
			// >, a comma or a caret), refuses the manifest there too, and so does an @ at a command's
			// start, which cmd.exe reads past.
			const lines = [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""];
			expect([test, uncounted(shown(run))]).toEqual([test, lines]);
			refusedWith(run, lines);
			const line = lineOf(await gate(repo, { names: true, forbidden: shadow }), "command-shadows");
			const named = ": packages/a/package.json (unsupported), packages/a/vitest.cmd (file)";
			expect([test, line.endsWith(named)]).toEqual([test, true]);
		}
	});

	it("passes vitest.config.js beside a script that starts vitest, and a command's name below a package folder or without an extension cmd.exe runs", async () => {
		const files = {
			"packages/a/package.json": '{ "name": "a", "scripts": { "test": "vitest run" } }\n',
			"packages/a/vitest.config.js": keepsFactory(""),
			"packages/a/vitest.ps1": "",
			"packages/a/vitest": "",
			"packages/a/src/node.cmd": "",
			"docs/pnpm.cmd": "",
		};
		passed(await gate(fixture({ files })));
	});

	it("refuses a package.json whose script starts a command by a path, with either separator, never reading what cmd.exe would find there", async () => {
		const manifest = (name: string, test: string): string =>
			`${JSON.stringify({ name, private: true, scripts: { test } })}\n`;
		const runnable = (rel: string): boolean => /\.(?:cmd|exe)$/i.test(rel);
		// The fourth element marks a row the reference check refuses the manifest in too: a backslash,
		// a character a script may not hold, and an assignment, whose = cmd.exe reads in a command's
		// first word.
		const cases: readonly (readonly [string, Fixture, string, true?])[] = [
			[
				"a / path beside a tracked command file named for its first part",
				{
					files: {
						"package.json": rootManifest({ test: "zz/foo" }),
						"zz.cmd": "@echo off\n",
					},
				},
				"package.json (unsupported)",
			],
			[
				"a \\ path to an ignored command file",
				{
					files: { "packages/a/package.json": manifest("a", "sub\\tool arg") },
					ignored: { "packages/a/sub/tool.cmd": "@echo off\n" },
				},
				"packages/a/package.json (unsupported)",
				true,
			],
			[
				"a quoted path after an assignment and another command",
				{ files: { "packages/a/package.json": manifest("a", 'tsc -b && CI=1 "./bin/post" x') } },
				"packages/a/package.json (unsupported)",
				true,
			],
			[
				"an installed tool's path",
				{ files: { "packages/a/package.json": manifest("a", "./node_modules/.bin/vitest run") } },
				"packages/a/package.json (unsupported)",
			],
		];
		for (const [label, tree, named, inRefs] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: runnable });
			const lines = [...(inRefs ? [LINE["refs-config"] ?? ""] : []), LINE["command-shadows"] ?? ""];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			expect([label, run.opens.filter(runnable)]).toEqual([label, []]);
			const line = lineOf(
				await gate(repo, { names: true, forbidden: runnable }),
				"command-shadows",
			);
			expect([label, line.endsWith(`: ${named}`)]).toEqual([label, true]);
		}
	});

	it("reads a path after a parenthesis inside double quotes as text, as cmd.exe and sh do, and refuses one that starts a command outside them", async () => {
		const manifest = (test: string): string =>
			`${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
		const at = (test: string): Fixture => ({
			files: { "packages/a/package.json": manifest(test), "packages/a/x.mjs": "export {};\n" },
		});
		// The reference check refuses the manifest for its parentheses and single quotes, characters a
		// script may not hold wherever they stand.
		const quoted = fixture(at(`node x.mjs "console.log(require('./package.json').name)"`));
		passed(await gate(quoted, { checks: ["command-shadows"] }));
		refusedWith(await gate(quoted), [LINE["refs-config"] ?? ""]);
		// A /regex/ there starts no command either; only the script-token check reads its token,
		// which starts with a slash, as a path outside the checkout.
		const regex = fixture(at('node x.mjs "process.exit(/^v2/.test(process.version) ? 0 : 1)"'));
		passed(await gate(regex, { checks: ["command-shadows"] }));
		refusedWith(await gate(regex), [LINE["refs-config"] ?? ""]);
		// Outside the quotes, a parenthesis still starts a command, and is outside the grammar the
		// reference check reads a script in.
		const outside = await gate(fixture(at('node x.mjs "x()" && (cd sub && ./run)')));
		refusedWith(outside, [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""]);
	});

	it("refuses a package.json whose script starts a command by a path that cmd.exe reads outside double quotes, or that holds a % or a caret outside them, never reading what cmd.exe would find there", async () => {
		const manifest = (test: string, config?: Readonly<Record<string, string>>): string =>
			`${JSON.stringify({ name: "a", private: true, ...(config === undefined ? {} : { config }), scripts: { test } })}\n`;
		const runnable = (rel: string): boolean => /\.(?:cmd|exe)$/i.test(rel);
		const evil = ".\\zzevil";
		// Each script starts only commands the command pin takes (node x.mjs, tsc -b), so its trick is
		// what refuses it; where the trick leaves cmd.exe a first word of its own, the pin refuses that
		// word too.
		const cases: readonly (readonly [string, string, Readonly<Record<string, string>>?])[] = [
			["a caret's quote, which toggles nothing", `node x.mjs ^" & ${evil} & node x.mjs "`],
			// cmd.exe parses each side of a pipe again, after the first parse has used the carets up.
			["a caret's & on a pipe's left side", `node x.mjs a ^& ${evil} | node x.mjs`],
			["a caret's & on a pipe's right side", `node x.mjs a | node x.mjs b ^& ${evil}`],
			["a caret's & in a block before a pipe", `(node x.mjs a ^& ${evil}) | node x.mjs`],
			["a caret's & with no pipe", `node x.mjs a ^& ${evil}`],
			["a caret's caret before a quote", `node x.mjs ^^" & ${evil} & node x.mjs "`],
			[
				"a caret's & that /s leaves outside the quotes",
				`"(node x.mjs" "a ^& ${evil}) | node x.mjs"`,
			],
			["a script in double quotes, which /s drops", `"node x.mjs & ${evil} & node x.mjs"`],
			[
				"a script whose first and last quotes /s drops, after a blank",
				` "node" "x.mjs a & ${evil}"`,
			],
			[
				"a script whose first and last quotes /s drops, after a tab",
				`\t"node" "x.mjs a & ${evil}"`,
			],
			["a script whose first and last quotes /s drops", `"node" "x.mjs a & ${evil}"`],
			["a carriage return inside quotes", `node x.mjs "a\r" & ${evil}`],
			[
				"a carriage return in a drive's working folder, which cmd.exe drops",
				"node x.mjs a & C\r:zzevil",
			],
			["a caret's >, which starts no redirection", `node x.mjs x ^>& ${evil}`],
			[
				"a % that gives a quote",
				`node x.mjs "%npm_package_config_q% & ${evil} & node x.mjs "`,
				{ q: '"' },
			],
			["a % that gives a command", "node x.mjs %npm_package_config_x%", { x: `& ${evil}` }],
			[
				"a % that gives a command's name",
				"tsc -b & %npm_package_config_tool% run",
				{ tool: "vitest" },
			],
		];
		// The reference check refuses every row's manifest too: sh reads a single & outside quotes
		// otherwise than cmd.exe, and cmd.exe reads a %, a caret outside double quotes, a carriage
		// return and the quotes /s drops otherwise than sh.
		for (const [label, test, config] of cases) {
			const repo = fixture({
				files: {
					"packages/a/package.json": manifest(test, config),
					"packages/a/x.mjs": "export {};\n",
				},
				ignored: {
					"packages/a/zzevil.cmd": "@echo off\r\n",
					"packages/a/vitest.cmd": "@echo off\r\n",
				},
			});
			const run = await gate(repo, { forbidden: runnable });
			const lines = [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			expect([label, run.opens.filter(runnable)]).toEqual([label, []]);
			const line = lineOf(
				await gate(repo, { names: true, forbidden: runnable }),
				"command-shadows",
			);
			expect([label, line.endsWith(": packages/a/package.json (unsupported)")]).toEqual([
				label,
				true,
			]);
		}
		// Truly quoted, a caret inside the quotes included: one node command each. The reference check
		// refuses each manifest for its single &, a character a script may not hold wherever it stands.
		for (const test of ['node x.mjs " & ./zzevil & node "', 'node x.mjs " ^& ./zzevil | sort"']) {
			const files = {
				"packages/a/package.json": manifest(test),
				"packages/a/x.mjs": "export {};\n",
			};
			const repo = fixture({ files });
			passed(await gate(repo, { checks: ["command-shadows"] }));
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		}
		// The same with a backslash inside the quotes: the script-token check refuses it for its
		// backslash, and the command check too, as its sh reading takes no backslash in a script.
		for (const test of [`node x.mjs " & ${evil} & node "`, `node x.mjs " ^& ${evil} | sort"`]) {
			const files = {
				"packages/a/package.json": manifest(test),
				"packages/a/x.mjs": "export {};\n",
			};
			const repo = fixture({ files });
			refusedWith(await gate(repo, { checks: ["refs-config"] }), [LINE["refs-config"] ?? ""]);
			refusedWith(await gate(repo), [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""]);
		}
	});

	it("refuses a command file beside a script whose first word cmd.exe reads past double quotes, carets and carriage returns, single quotes kept or not", async () => {
		const manifest = (test: string): string =>
			`${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
		const shadow = (rel: string): boolean => /\.cmd$/i.test(rel);
		// Each script is one the command-name check doesn't follow, which refuses the manifest too.
		const cases: readonly (readonly [string, string])[] = [
			['tsc -v & vi"test" run', "vitest.cmd"],
			['"vi"test run', "vitest.cmd"],
			["tsc -v & 'vitest' run", "'vitest'.cmd"],
			["tsc -v & 'vitest' run", "vitest.cmd"],
			['tsc -v & "vi test" run', "vi test.cmd"],
			['tsc -v & "vi&test" run', "vi&test.cmd"],
			["tsc -v & vi^&test run", "vi&test.cmd"],
			['tsc -v & "a,b" run', "a,b.cmd"],
			['tsc -v & "vi^test" run', "vi^test.cmd"],
			["tsc -v & vi^ test run", "vi.cmd"],
			["tsc -v & vitest^", "vitest.cmd"],
			["tsc -v & vi\rtest run", "vitest.cmd"],
		];
		for (const [test, planted] of cases) {
			const repo = fixture({
				files: { "packages/a/package.json": manifest(test) },
				ignored: { [`packages/a/${planted}`]: "@echo off\r\n" },
			});
			const run = await gate(repo, { forbidden: shadow });
			// A single & outside quotes, as sh reads one, is outside the grammar the reference check
			// reads a script in, which refuses the manifest there too, and so does a script that starts
			// with a quote, which cmd.exe's /s drops.
			const lines = [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""];
			expect([test, uncounted(shown(run))]).toEqual([test, lines]);
			refusedWith(run, lines);
			const line = lineOf(await gate(repo, { names: true, forbidden: shadow }), "command-shadows");
			const named = `: packages/a/package.json (unsupported), packages/a/${planted} (file)`;
			expect([test, line.endsWith(named)]).toEqual([test, true]);
		}
	});

	it("refuses a package.json whose script starts a command from a drive's own working folder, which cmd.exe runs from the package folder, in either case and on any drive, never reading what it would find there", async () => {
		const manifest = (name: string, test: string): string =>
			`${JSON.stringify({ name, private: true, scripts: { test } })}\n`;
		const runnable = (rel: string): boolean => /\.(?:cmd|exe)$/i.test(rel);
		const cases: readonly (readonly [string, Fixture, string])[] = [
			[
				"C:foo beside a tracked foo.cmd",
				{
					files: {
						"packages/a/package.json": manifest("a", "C:foo arg"),
						"packages/a/foo.cmd": "@echo off\n",
					},
				},
				"packages/a/package.json",
			],
			[
				"c:foo.cmd beside an untracked foo.cmd",
				{
					files: { "packages/a/package.json": manifest("a", "c:foo.cmd") },
					untracked: { "packages/a/foo.cmd": "@echo off\n" },
				},
				"packages/a/package.json",
			],
			[
				"D:tool after another command, beside an ignored tool.exe in the root",
				{
					files: { "package.json": rootManifest({ test: "tsc -b && D:tool run" }) },
					ignored: { "tool.exe": "" },
				},
				"package.json",
			],
		];
		for (const [label, tree, named] of cases) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: runnable });
			// The script-token check refuses it as a path that leaves the checkout, and the command-name
			// check as a command started by a path.
			const lines = [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""];
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
			expect([label, run.opens.filter(runnable)]).toEqual([label, []]);
			const listed = shown(await gate(repo, { names: true, forbidden: runnable }));
			expect([label, listed[0]?.endsWith(`: ${named} (outside)`)]).toEqual([label, true]);
			expect([label, listed[1]?.endsWith(`: ${named} (unsupported)`)]).toEqual([label, true]);
		}
	});

	// Each script alone in packages/a's manifest, refused by the command-name check, which names only
	// the manifest, with nothing held opened, nothing it names read and no child but git's listing;
	// the first also counts only without --names, as every row's refusal reads the same.
	async function scriptsRefused(rows: readonly string[]): Promise<void> {
		const checks: readonly GateCheck[] = ["command-shadows"];
		for (const [at, test] of rows.entries()) {
			const manifest = manifestText({ name: "a", private: true, scripts: { test } });
			const repo = fixture({ files: { "packages/a/package.json": manifest } });
			const forbidden = (rel: string): boolean => rel.startsWith("packages/a/gen/");
			if (at === 0)
				refusedWith(await gate(repo, { checks, forbidden }), [LINE["command-shadows"] ?? ""]);
			const named = await gate(repo, { checks, names: true, forbidden });
			const label = scrub(test);
			expect([label, uncounted(shown(named)), named.refused, onlyListing(named)]).toEqual([
				label,
				[`${LINE["command-shadows"]}: packages/a/package.json (unsupported)`],
				[],
				true,
			]);
		}
	}

	// A manifest whose scripts are `followed`, beside the files they name: passed by the command-name
	// check.
	async function scriptsFollowed(followed: readonly string[]): Promise<void> {
		const scripts = Object.fromEntries(followed.map((script, at) => [`s${at}`, script]));
		const files = {
			"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts })}\n`,
			...Object.fromEntries(FOLLOWED_FILES.map((rel) => [rel, "export {};\n"])),
		};
		passed(await gate(fixture({ files }), { checks: ["command-shadows"] }));
	}

	it("refuses a package.json whose script holds a sh expansion, in double quotes, single quotes or none, naming only the manifest and reading nothing it names", async () => {
		await scriptsRefused([...(RULE_ROWS["sh-expansion"] ?? []), "node a.js '$HOME'"]);
	});

	it("refuses a package.json whose script holds a glob, brace or ~ outside double quotes", async () => {
		await scriptsRefused([
			...(RULE_ROWS["sh-glob"] ?? []),
			...(RULE_ROWS["sh-brace"] ?? []),
			...(RULE_ROWS["sh-tilde"] ?? []),
			"node a.js '*.js'",
		]);
		await scriptsFollowed(['node a.js "*"', "vitest run --mode heavy"]);
	});

	it("refuses a package.json whose script holds a backslash, a quote inside a word, an open quote or a #", async () => {
		await scriptsRefused(RULE_ROWS["sh-word"] ?? []);
	});

	it("refuses a package.json whose script feeds a command from a file", async () => {
		await scriptsRefused(RULE_ROWS["sh-input"] ?? []);
		await scriptsFollowed(['node a.js "a < b"']);
	});

	it("refuses a package.json whose script holds a character outside printable ASCII, tab and line feed", async () => {
		await scriptsRefused(RULE_ROWS["sh-character"] ?? []);
	});

	it("refuses a package.json whose script starts a command in a way cmd.exe reads past and the gate doesn't", async () => {
		await scriptsRefused([
			...(RULE_ROWS["cmd-redirection"] ?? []),
			...(RULE_ROWS["cmd-assignment"] ?? []),
			...(RULE_ROWS["cmd-lead"] ?? []),
		]);
	});

	// sh-unlisted's rows hold the scripts whose ;, parenthesis or single quote would let cmd.exe start
	// a command, or give one arguments, that sh's reading doesn't; sh-redirection's, those whose
	// redirection cmd.exe ends at a comma or = and so gives the command more, or runs what follows.
	it.each(["cmd-word", "node-form", "pnpm-form", "tool-args", "sh-unlisted", "sh-redirection"])(
		"refuses a package.json whose script starts a command this check doesn't follow, or passes an argument it doesn't pin, naming only the manifest: %s",
		async (id) => {
			await scriptsRefused(RULE_ROWS[id] ?? []);
		},
	);

	// pnpm runs a script that isn't a string as its string form, and an element of a scripts array by
	// its index (pnpm run 0).
	const evil = { "packages/a/evil.config.mjs": "export default {};\n" };
	const scriptsOfA = (scripts: unknown): string =>
		`${JSON.stringify({ name: "a", private: true, scripts })}\n`;
	const unreadTrees: readonly (readonly [string, Fixture])[] = [
		[
			"an array holding a form the reader refuses",
			{
				files: {
					"packages/a/package.json": scriptsOfA({ test: ["vitest run --config evil.config.mjs"] }),
				},
				ignored: evil,
			},
		],
		[
			"a number beside a listed 1.cmd",
			{
				files: {
					"packages/a/package.json": scriptsOfA({ test: 1 }),
					"packages/a/1.cmd": "@echo off\r\n",
				},
			},
		],
		[
			"a boolean beside a listed true.cmd",
			{
				files: {
					"packages/a/package.json": scriptsOfA({ test: true }),
					"packages/a/true.cmd": "@echo off\r\n",
				},
			},
		],
		[
			"a scripts array whose element the root's script runs by its index",
			{
				files: {
					"package.json": rootManifest({ test: "pnpm --filter a run 0" }),
					"packages/a/package.json": scriptsOfA(["vitest run --config evil.config.mjs"]),
				},
				ignored: evil,
			},
		],
	];
	// A repeated scripts key whose last value is an array: parseJson refuses the manifest whole.
	const unreadTwice: Fixture = {
		files: {
			"packages/a/package.json":
				'{ "name": "a", "private": true, "scripts": { "test": "vitest run" }, "scripts": ["vitest run --config evil.config.mjs"] }\n',
		},
		ignored: evil,
	};
	const unreadNamed = (rel: string): boolean =>
		/^packages\/a\/(?:evil\.config\.mjs|1\.cmd|true\.cmd)$/.test(rel);

	it("refuses a package.json whose scripts field isn't an object or holds a script that isn't a string, naming only the manifest and reading nothing it names", async () => {
		const checks: readonly GateCheck[] = ["command-shadows"];
		// refs-config, which reads the scripts too, refuses each manifest as well, and the ignored config
		// a script names as a leftover.
		const lines = [LINE["refs-config"] ?? "", LINE["command-shadows"] ?? ""];
		for (const [label, tree] of unreadTrees) {
			const repo = fixture(tree);
			const run = await gate(repo, { forbidden: unreadNamed });
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines, Object.keys(tree.ignored ?? {}), STOP_LINE);
			const named = await gate(repo, { checks, names: true, forbidden: unreadNamed });
			expect([label, uncounted(shown(named)), named.refused, onlyListing(named)]).toEqual([
				label,
				[`${LINE["command-shadows"]}: packages/a/package.json (unsupported)`],
				[],
				true,
			]);
		}
	});

	const SKIPPING: readonly LibraryChange[] = [
		{
			file: "tools/verify/lib/gate.ts",
			from: "if (!isObject(scripts)) return null;",
			to: "if (!isObject(scripts)) continue;",
		},
		{
			file: "tools/verify/lib/gate.ts",
			from: 'if (typeof script !== "string") return null;',
			to: 'if (typeof script !== "string") continue;',
		},
	];

	it("refuses a package.json that gives scripts twice as one that doesn't parse, and by its later copy under command-shadows too in a copy that parses it", async () => {
		const repo = fixture(unreadTwice);
		const run = await gate(repo, { forbidden: unreadNamed });
		refusedWith(run, [LINE.G10a ?? "", LINE["refs-config"] ?? ""]);
		const named = uncounted(shown(await gate(repo, { names: true, forbidden: unreadNamed })));
		expect(named).toEqual([
			`${LINE.G10a}: packages/a/package.json`,
			`${LINE["refs-config"]}: packages/a/package.json (unparsable)`,
		]);
		const configs = LINE["refs-config"] ?? "";
		const copies: readonly (readonly [readonly LibraryChange[], readonly string[]])[] = [
			[[KEY_TWICE], [configs, LINE["command-shadows"] ?? ""]],
			[[KEY_TWICE, ...SKIPPING], [configs]],
		];
		for (const [changes, lines] of copies) {
			const parsed = await gate(repo, {
				library: await copyWith(changes),
				forbidden: unreadNamed,
			});
			refusedWith(parsed, lines, Object.keys(evil), STOP_LINE);
		}
	});

	it("lets a script that isn't a string, and a scripts field that isn't an object, through command-shadows once its reader skips them again", async () => {
		const copy = await copyWith(SKIPPING);
		// refs-config still refuses each.
		for (const [label, tree] of unreadTrees) {
			const run = await gate(fixture(tree), { library: copy, forbidden: unreadNamed });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["refs-config"]]]);
			refusedWith(run, [LINE["refs-config"] ?? ""], Object.keys(tree.ignored ?? {}), STOP_LINE);
		}
	});

	it("lets a followed command take what cmd.exe reads past a ;, a parenthesis or a single quote once sh's reading takes them again", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'const SH_OPERATOR = "&|\\n";',
				to: 'const SH_OPERATOR = "&|;()\\n";',
			},
			{
				file: "tools/verify/lib/gate.ts",
				from: `else if (char === '"') {\n\t\t\tif (word !== "")`,
				to: `else if (char === "'" || char === '"') {\n\t\t\tif (word !== "")`,
			},
		]);
		const config = { "packages/a/evil.config.mjs": "export default {};\n" };
		const cases: readonly (readonly [string, Fixture["ignored"]])[] = [
			["vitest run ; node a.js --config evil.config.mjs", config],
			["vitest run (node a.js --config evil.config.mjs )", config],
			["node a.js 'x & pnpm run start '", { "packages/a/server.js": "1;\n" }],
		];
		const ignored = (rel: string): boolean => /^packages\/a\/(?:evil|server)\./.test(rel);
		for (const [test, files] of cases) {
			const manifest = `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
			const repo = fixture({
				files: { "packages/a/package.json": manifest, "packages/a/a.js": "export {};\n" },
				ignored: files,
			});
			// refs-config refuses each script's characters too, and the ignored config a --config word
			// names as a leftover, through the copy as well.
			const named = files === config ? Object.keys(config) : [];
			const configs = LINE["refs-config"] ?? "";
			const lines = [configs, LINE["command-shadows"] ?? ""];
			refusedWith(await gate(repo, { forbidden: ignored }), lines, named, STOP_LINE);
			const run = await gate(repo, { library: copy, forbidden: ignored });
			refusedWith(run, [configs], named, STOP_LINE);
		}
	});

	// cmd.exe ends a redirection's target at a comma or =: tsc then builds one more project, and the
	// rest of a leading redirection's target runs as the command.
	it("lets a followed command take the rest of a redirection's target, or run it, once sh's reading follows a plain-word target again", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: '} else if (char === ">") return { stop: "sh-redirection" };',
				to: '} else if (char === ">") {\n\t\t\tendWord();\n\t\t\twhile (" \\t>".includes(script.charAt(at + 1))) at++;\n\t\t\twhile (SH_PLAIN.test(script.charAt(at + 1))) at++;\n\t\t}',
			},
		]);
		const project = '{ "files": [] }\n';
		const cases: readonly (readonly [string, Fixture["ignored"]])[] = [
			["tsc -b >out,x.json", { "packages/a/,x.json": project }],
			["tsc -b >out=x.json", { "packages/a/=x.json": project }],
			["tsc -b > out,x.json", { "packages/a/,x.json": project }],
			["tsc -b >>out,x.json", { "packages/a/,x.json": project }],
			[">out,x tsc -b", { "packages/a/x.cmd": "@echo off\r\n" }],
		];
		const ignored = (rel: string): boolean => /^packages\/a\/(?:[,=]x\.json|x\.cmd)$/.test(rel);
		for (const [test, files] of cases) {
			const manifest = `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
			const repo = fixture({ files: { "packages/a/package.json": manifest }, ignored: files });
			// refs-config refuses each script's > too, through the copy as well.
			const configs = LINE["refs-config"] ?? "";
			const lines = [configs, LINE["command-shadows"] ?? ""];
			refusedWith(await gate(repo, { forbidden: ignored }), lines);
			refusedWith(await gate(repo, { library: copy, forbidden: ignored }), [configs]);
		}
	});

	it("lets node run a file the token reader splits or skips once node's file word may hold =, a comma or a colon", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'return NODE_FILE_UNREAD.test(file.text) ? "node-form" : null;',
				to: "return null;",
			},
		]);
		const cases: readonly (readonly [string, Fixture["ignored"]])[] = [
			["node ./x=y.cjs", { "packages/a/x=y.cjs": "1;\n" }],
			["node ./x,y.cjs", { "packages/a/x,y.cjs": "1;\n" }],
			// On Windows, the stream y.cjs of the listed file x.
			["node ./x:y.cjs", {}],
		];
		const ran = (rel: string): boolean => /^packages\/a\/x[=,:]/.test(rel);
		for (const [test, ignored] of cases) {
			const manifest = `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
			const files = { "packages/a/package.json": manifest, "packages/a/x": "listed\n" };
			const repo = fixture({ files, ignored });
			// refs-config refuses the comma too, through the copy as well.
			const configs = test.includes(",") ? [LINE["refs-config"] ?? ""] : [];
			const lines = [...configs, LINE["command-shadows"] ?? ""];
			refusedWith(await gate(repo, { forbidden: ran }), lines);
			const run = await gate(repo, { library: copy, forbidden: ran });
			if (configs.length === 0) passed(run);
			else refusedWith(run, configs);
		}
	});

	// node runs a file word of any name: x, x.txt and x.md as CommonJS (x as ESM in a type-module
	// package), a folder by its package.json's main, and x.node as a native addon. No reader here
	// reads one as code, so a require in it, literal or computed, would run unchecked.
	const intoRoot = (up: string): string =>
		`require(${JSON.stringify(`${up}${root}src/index.ts`)});\n`;
	const computed = 'const p = ["./gen", "evil.cjs"].join("/");\nrequire(p);\n';
	const nodeWords: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
		["node x", { "packages/a/x": intoRoot("../../") }],
		["node x.txt", { "packages/a/x.txt": intoRoot("../../") }],
		["node ./x.txt", { "packages/a/x.txt": intoRoot("../../") }],
		["node x.md", { "packages/a/x.md": intoRoot("../../") }],
		[
			"node lib",
			{
				"packages/a/lib/package.json": '{ "main": "x.txt" }\n',
				"packages/a/lib/x.txt": intoRoot("../../../"),
			},
		],
		["node x.node", { "packages/a/x.node": "\u007fELF\n" }],
		["node x.txt", { "packages/a/x.txt": computed }],
	];
	const nodeRan = (rel: string): boolean =>
		/^packages\/a\/(?:x(?:\.txt|\.md|\.node)?|lib\/x\.txt)$/.test(rel);
	const nodeTree = (test: string, files: Readonly<Record<string, string>>): TempRepo =>
		fixture({
			files: {
				"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`,
				...files,
			},
		});

	it("refuses node's file word without a code extension, naming only the manifest and reading nothing it runs", async () => {
		for (const [test, files] of nodeWords) {
			const label = `${test}: ${Object.keys(files).join(", ")}`;
			const repo = nodeTree(test, files);
			const run = await gate(repo, { forbidden: nodeRan });
			expect([label, uncounted(shown(run))]).toEqual([label, [LINE["command-shadows"]]]);
			refusedWith(run, [LINE["command-shadows"] ?? ""]);
			const named = uncounted(shown(await gate(repo, { names: true, forbidden: nodeRan })));
			expect([label, named]).toEqual([
				label,
				[`${LINE["command-shadows"]}: packages/a/package.json (unsupported)`],
			]);
		}
	});

	it("passes node's file word with each code extension, and reads that file as code", async () => {
		for (const extension of ["js", "mjs", "cjs", "ts", "mts", "cts"]) {
			passed(
				await gate(nodeTree(`node x.${extension}`, { [`packages/a/x.${extension}`]: "1;\n" })),
			);
		}
		const repo = nodeTree("node x.cjs", { "packages/a/x.cjs": intoRoot("../../") });
		refusedWith(await gate(repo), [LINE.G6 ?? "", LINE["refs-modules"] ?? ""]);
	});

	// For a file word that names no file, node's main lookup loads <word>.js, .json or .node in its
	// place, in a type-module package too: here a native addon or a JSON file beside x.js, x.ts or
	// x.cjs, which no check reads as what node makes of it. The word must name a listed regular file.
	const addon = "\u007fELF\n";
	const missing: readonly (readonly [string, string, "a package" | "a type-module package"])[] = [
		["node x.js", "packages/a/x.js.node", "a package"],
		["node x.ts", "packages/a/x.ts.node", "a package"],
		["node x.cjs", "packages/a/x.cjs.node", "a package"],
		["node x.js", "packages/a/x.js.node", "a type-module package"],
		["node x.ts", "packages/a/x.ts.node", "a type-module package"],
		["node x.cjs", "packages/a/x.cjs.node", "a type-module package"],
		["node ./x.js", "packages/a/x.js.json", "a package"],
		["node --disable-sigusr1 x.mjs", "packages/a/x.mjs.node", "a package"],
	];
	it.each(missing)(
		"refuses %s with only %s beside it, in %s, as a word that names no file, reading neither",
		async (test, beside, kind) => {
			const type = kind === "a package" ? {} : { type: "module" };
			const manifest = { name: "a", private: true, ...type, scripts: { test } };
			const text = beside.endsWith(".json") ? "{}\n" : addon;
			const repo = fixture({
				files: { "packages/a/package.json": `${JSON.stringify(manifest)}\n`, [beside]: text },
			});
			const forbidden = (rel: string): boolean => rel === beside;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""]);
			const named = uncounted(shown(await gate(repo, { names: true, forbidden })));
			expect(named).toEqual([`${LINE["refs-config"]}: packages/a/package.json (unsupported)`]);
		},
	);

	it("refuses node's file word that names a folder, which node runs by its package.json's main", async () => {
		const repo = nodeTree("node y.js", {
			"packages/a/y.js/package.json": '{ "main": "x.txt" }\n',
			"packages/a/y.js/x.txt": intoRoot("../../../"),
		});
		const forbidden = (rel: string): boolean => rel === "packages/a/y.js/x.txt";
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""]);
		const named = uncounted(shown(await gate(repo, { names: true, forbidden })));
		expect(named).toEqual([`${LINE["refs-config"]}: packages/a/y.js (dir)`]);
	});

	// The script's own path tokens are read as modules from the package folder, and tsc's candidates
	// for y.js name y.js itself, so the folder stays refused without the file word rule.
	it("refuses node's file word that names a folder through the script's path tokens alone, and passes it once neither reads it", async () => {
		const word = {
			file: "tools/verify/lib/gate.ts",
			from: "\t\t\t\telse node.file(rel);\n",
			to: "",
		};
		const tokens = {
			file: "tools/verify/lib/references.ts",
			from: "if (anchor !== null) scriptToken(input, candidates, file, anchor, value);",
			to: "",
		};
		const repo = nodeTree("node y.js", {
			"packages/a/y.js/package.json": '{ "main": "x.txt" }\n',
			"packages/a/y.js/x.txt": intoRoot("../../../"),
		});
		const forbidden = (rel: string): boolean => rel === "packages/a/y.js/x.txt";
		const library = await copyWith([word]);
		refusedWith(await gate(repo, { forbidden, library }), [LINE["refs-config"] ?? ""]);
		const named = uncounted(shown(await gate(repo, { names: true, forbidden, library })));
		expect(named).toEqual([`${LINE["refs-config"]}: packages/a/y.js (dir)`]);
		passed(await gate(repo, { forbidden, library: await copyWith([word, tokens]) }));
	});

	// TypeScript's compiler file lib/_tsc.js is a file word the command pin takes. The file word rule
	// refuses it in a node_modules folder no listing holds, and by an absolute path, which leaves the
	// checkout, without the script's path tokens too.
	const tscFiles: readonly (readonly [string, string, "unsupported" | "outside"])[] = [
		[
			"node node_modules/typescript/lib/_tsc.js -b --generateTrace -x true",
			"packages/a/package.json",
			"unsupported",
		],
		[
			"node ../../node_modules/typescript/lib/_tsc.js -b --generateTrace -x true",
			"packages/a/package.json",
			"unsupported",
		],
		[
			"node node_modules/typescript/lib/_tsc.js -b --generateTrace -x true",
			"package.json",
			"unsupported",
		],
		["node /x/_tsc.js -b", "packages/a/package.json", "outside"],
	];
	it.each(tscFiles)(
		"refuses %s in %s as %s by the file word rule alone",
		async (script, manifest, kind) => {
			const repo =
				manifest === "package.json"
					? fixture({ files: { "package.json": rootManifest({ typecheck: script }) } })
					: nodeTree(script, {});
			const tokens = await copyWith([
				{
					file: "tools/verify/lib/references.ts",
					from: "if (anchor !== null) scriptToken(input, candidates, file, anchor, value);",
					to: "",
				},
			]);
			for (const library of [REAL, tokens]) {
				refusedWith(await gate(repo, { library }), [LINE["refs-config"] ?? ""]);
				const named = uncounted(shown(await gate(repo, { names: true, library })));
				expect(named).toEqual([`${LINE["refs-config"]}: ${manifest} (${kind})`]);
			}
		},
	);

	it("refuses node's file word that names an ignored file, as a leftover, without reading it", async () => {
		const rel = "packages/a/x.js";
		const repo = fixture({
			files: {
				"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts: { test: "node x.js" } })}\n`,
			},
			ignored: { [rel]: intoRoot("../../") },
		});
		const forbidden = (open: string): boolean => open === rel;
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
	});

	// node follows a link on its file word's way, to a file or a folder no check here reads. The word
	// is refused by that link's kind, naming the word's path, and nothing is read through the link.
	// Each link is ignored, so no listing names it: refs-config alone names `named`, each by the
	// link's kind (node's file word, and the script's own reference where it reaches the link), and
	// the whole gate refuses it.
	const throughLink = async (
		repo: TempRepo,
		link: string,
		named: readonly string[],
	): Promise<void> => {
		const forbidden = (open: string): boolean => open === link || open.startsWith(`${link}/`);
		const checks: readonly GateCheck[] = ["refs-config"];
		refusedWith(await gate(repo, { checks, forbidden }), [LINE["refs-config"] ?? ""]);
		const lines = uncounted(shown(await gate(repo, { checks, names: true, forbidden })));
		expect(lines).toHaveLength(1);
		const names = (lines[0] ?? "").slice(`${LINE["refs-config"]}: `.length).split(", ");
		const linked = names.map((name) => name.replace(/ \(redirect\)$/, " (link)"));
		expect(linked).toEqual(named.map((rel) => `${rel} (link)`));
		const run = await gate(repo, { forbidden });
		expect(run.result.ok).toBe(false);
		expect(run.refused).toEqual([]);
	};

	it("refuses node's file word that names a file symlink, reading nothing through it", async (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const rel = "packages/a/x.js";
		const repo = nodeTree("node x.js", {});
		writeFileSync(path.join(repo.outside, "x.js"), intoRoot("../../"));
		repo.ignore(rel);
		repo.link(rel, path.join(repo.outside, "x.js"), "file");
		await throughLink(repo, rel, [rel]);
	});

	it("refuses node's file word that names a junction, which node runs by its package.json's main, reading nothing through it", async () => {
		const rel = "packages/a/x.js";
		const repo = nodeTree("node x.js", NO_EMIT);
		mkdirSync(path.join(repo.outside, "x"), { recursive: true });
		writeFileSync(path.join(repo.outside, "x", "package.json"), '{ "main": "x.txt" }\n');
		writeFileSync(path.join(repo.outside, "x", "x.txt"), intoRoot("../../"));
		repo.ignore(rel);
		repo.link(rel, path.join(repo.outside, "x"), "junction");
		await throughLink(repo, rel, [rel]);
	});

	// The script's own reference names the TypeScript files x.js may stand for there too.
	it("refuses node's file word below a junction on its way, reading nothing through it", async () => {
		const link = "packages/a/lib";
		const repo = nodeTree("node lib/x.js", NO_EMIT);
		mkdirSync(path.join(repo.outside, "lib"), { recursive: true });
		writeFileSync(path.join(repo.outside, "lib", "x.js"), intoRoot("../../"));
		repo.ignore(link);
		repo.link(link, path.join(repo.outside, "lib"), "junction");
		const named = ["x.js", "x.ts", "x.tsx", "x.d.ts"].map((name) => `${link}/${name}`);
		await throughLink(repo, link, named);
	});

	it("refuses the root's scripts once a file they run is missing", async () => {
		for (const rel of ROOT_FILES) {
			const repo = fixture({ without: [rel] });
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
			const named = uncounted(shown(await gate(repo, { names: true })));
			expect([rel, named]).toEqual([rel, [`${LINE["refs-config"]}: package.json (unsupported)`]]);
		}
	});

	it("lets node run a file word without a code extension once its file word may have any name", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: '\t\t\tif (!NODE_CODE.test(file.text)) return "node-form";\n',
				to: "",
			},
		]);
		for (const [test, files] of nodeWords) {
			const repo = nodeTree(test, files);
			refusedWith(await gate(repo, { forbidden: nodeRan }), [LINE["command-shadows"] ?? ""]);
			passed(await gate(repo, { library: copy, forbidden: nodeRan }));
		}
	});

	// pnpm runs node server.js for a start script the manifest doesn't define.
	it("lets pnpm run start reach an ignored server.js once a start script may be named", async () => {
		const copy = await copyWith([
			{ file: "tools/verify/lib/gate.ts", from: ' && script !== "start"', to: "" },
		]);
		const server = (rel: string): boolean => rel === "packages/a/server.js";
		// refs-config refuses a pnpm command with no --filter too, through the copy as well.
		const cases: readonly (readonly [string, readonly string[]])[] = [
			["pnpm --filter a run start", []],
			["pnpm run start", [LINE["refs-config"] ?? ""]],
		];
		for (const [test, configs] of cases) {
			const manifest = `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
			const repo = fixture({
				files: { "packages/a/package.json": manifest },
				ignored: { "packages/a/server.js": "1;\n" },
			});
			const lines = [...configs, LINE["command-shadows"] ?? ""];
			refusedWith(await gate(repo, { forbidden: server }), lines);
			const run = await gate(repo, { library: copy, forbidden: server });
			if (configs.length === 0) passed(run);
			else refusedWith(run, configs);
		}
	});

	it("refuses a pnpm filter that names a reserved package, which the name map leaves out", async () => {
		const manifest = {
			name: "fixture",
			private: true,
			type: "module",
			packageManager: ownPackageManager,
			scripts: { test: "pnpm --filter held run test" },
		};
		const repo = fixture({ files: { "package.json": `${JSON.stringify(manifest)}\n` } });
		const checks: readonly GateCheck[] = ["command-shadows"];
		refusedWith(await gate(repo, { checks }), [LINE["command-shadows"] ?? ""]);
		const named = uncounted(shown(await gate(repo, { checks, names: true })));
		expect(named).toEqual([`${LINE["command-shadows"]}: package.json (unsupported)`]);
		// The same filter names packages/a's package.
		const own = { ...manifest, scripts: { test: "pnpm --filter a run test" } };
		passed(
			await gate(fixture({ files: { "package.json": `${JSON.stringify(own)}\n` } }), { checks }),
		);
	});

	it("refuses a pnpm filter that pnpm reads as a selector though a package is named so, and lets it through once any name in the map may be one", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "if (!plainFilter(name) || !names.has(name)) return false;",
				to: "if (!names.has(name)) return false;",
			},
		]);
		const test = "pnpm --filter !b --fail-if-no-match run test";
		const files = {
			"package.json": rootManifest({ test }),
			"packages/b/package.json": '{ "name": "!b" }\n',
		};
		const repo = fixture({ files });
		// refs-config refuses the script's ! too, through the copy as well.
		const configs = LINE["refs-config"] ?? "";
		const lines = [configs, LINE["command-shadows"] ?? ""];
		refusedWith(await gate(repo), lines);
		const named = uncounted(shown(await gate(repo, { names: true })));
		expect(named).toEqual(lines.map((line) => `${line}: package.json (unsupported)`));
		refusedWith(await gate(repo, { library: copy }), [configs]);
	});

	it("passes every script form the branches use, and the operators both shells read alike", async () => {
		await scriptsFollowed(FOLLOWED);
	});

	it("lets a refused script through once the command-name check stops reading scripts", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "(own !== null && scriptsUnsupported(own, packageNames))",
				to: "false",
			},
		]);
		const manifest = `${JSON.stringify({ name: "a", private: true, scripts: { test: "node $F" } })}\n`;
		const repo = fixture({ files: { "packages/a/package.json": manifest } });
		// refs-config refuses the script's $ too, through the copy as well.
		const configs = LINE["refs-config"] ?? "";
		refusedWith(await gate(repo, { library: copy }), [configs]);
		refusedWith(await gate(repo), [configs, LINE["command-shadows"] ?? ""]);
	});

	it("stops on a listing problem with the listing's line and the stop line only", async () => {
		const repo = fixture();
		const spy = readerSpy(repo.dir);
		const result = await runGate({
			root: repo.dir,
			env: gitEnvOf(repo),
			fs: spy.fs,
			git: async () => ({ code: 128, stdout: "" }),
		});
		expect(result).toEqual({
			ok: false,
			lines: ["reserved tripwire: git exited 128; nothing was checked", STOP_LINE],
			listing: null,
			tracked: [],
		});
		expect([...spy.opens, ...spy.readdirs]).toEqual([]);
	});
});

// tsdown, which a package script may run alone, loads a config by name from its folder and each folder
// above it, or its package.json's tsdown field, and builds the config's entry into its outDir: held as
// a vite build's files and its outDir are.
describe("tsdown's config", () => {
	const manifest = (extra: Readonly<Record<string, unknown>> = {}): string =>
		`${JSON.stringify({ name: "a", private: true, type: "module", scripts: { build: "tsdown" }, ...extra })}\n`;
	const own = {
		"packages/a/package.json": manifest(),
		"packages/a/tsconfig.json": '{ "include": ["src/**/*.ts"] }\n',
	};
	const built = (tree: Fixture = {}): TempRepo =>
		fixture({ ...tree, files: { ...own, ...tree.files } });
	const evil =
		'import { writeFileSync } from "node:fs";\n\nwriteFileSync("ran.txt", "x");\nexport default {};\n';
	const intoRoot = `../../${root}src/index.ts`;
	const target = scrub(`${root}src/index.ts`);
	const json = (config: unknown): string => `${JSON.stringify(config)}\n`;
	// m1's, m8's and m9's two configs, as they are there.
	const fakes =
		'import { defineConfig, type UserConfig } from "tsdown";\n\n// One .mjs and .d.mts per module directly under src/; hono and @hono/node-server stay dependencies.\nconst config: UserConfig = defineConfig({\n\tentry: ["src/*.ts"],\n\tformat: "esm",\n\tplatform: "node",\n\tdts: { generator: "oxc" },\n});\n\nexport default config;\n';
	const protocol =
		'import type { UserConfig } from "tsdown";\n\n// One .mjs and .d.mts per module. Declarations come from isolated declarations through Oxc, so no\n// TypeScript API is loaded (TypeScript 7\'s package exports none).\nconst config: UserConfig = {\n\tentry: ["src/*.ts"],\n\tunbundle: true,\n\tformat: "esm",\n\tplatform: "node",\n\tfixedExtension: true,\n\tdts: { generator: "oxc" },\n};\n\nexport default config;\n';
	// tools/egress-recorder's config on m2 to m11, as it is there: clean is tsdown's own default.
	const egress =
		'import type { UserConfig } from "tsdown";\n\nconst config: UserConfig = {\n\tentry: ["src/index.ts"],\n\tformat: "esm",\n\tplatform: "node",\n\tfixedExtension: true,\n\tdts: { generator: "oxc" },\n\tclean: true,\n};\n\nexport default config;\n';
	// refs-config's line with names, alone, without its count.
	const named = async (repo: TempRepo): Promise<string> =>
		uncounted(shown(await gate(repo, { names: true, checks: ["refs-config"] })))[0] ?? "";

	it.each([
		["no config", {}],
		["m1's packages/fakes config", { "packages/a/tsdown.config.ts": fakes }],
		["m1's packages/protocol config", { "packages/a/tsdown.config.ts": protocol }],
		["tools/egress-recorder's config, with clean: true", { "packages/a/tsdown.config.ts": egress }],
		[
			"a module's array",
			{ "packages/a/tsdown.config.mjs": 'export default [{ entry: "src/index.ts" }];\n' },
		],
		[
			"a JSON config",
			{ "packages/a/tsdown.config.json": json({ entry: ["src/index.ts"], outDir: "out/lib" }) },
		],
		[
			"an entry object and an outDir back into the package",
			{
				"packages/a/tsdown.config.json": json({
					entry: { x: "src/index.ts" },
					outDir: "../a/dist",
				}),
			},
		],
		[
			"a config in the folder holding the packages",
			{ "packages/tsdown.config.json": json({ outDir: "dist" }) },
		],
		[
			"a config in the root",
			{ "tsdown.config.json": json({ entry: ["src/*.ts"], outDir: "dist" }) },
		],
	] as const)("passes %s that stays in its package", async (_label, files) => {
		passed(await gate(built({ files })));
	});

	it.each(["ts", "mts", "cts", "js", "mjs", "cjs", "json", "TS"])(
		"refuses an ignored tsdown.config.%s in the package folder, as a leftover, without reading it",
		async (extension) => {
			const rel = `packages/a/tsdown.config.${extension}`;
			const repo = built({ ignored: { [rel]: evil } });
			const forbidden = (open: string): boolean => open === rel;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unlisted)`);
		},
	);

	it.each(["packages/tsdown.config.ts", "tsdown.config.mjs", "TSDOWN.CONFIG.JSON"])(
		"refuses an ignored %s, in the folder holding the packages or in the root",
		async (rel) => {
			const repo = built({ ignored: { [rel]: evil } });
			const forbidden = (open: string): boolean => open === rel;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unlisted)`);
		},
	);

	it.each([
		[
			"a JSON config's entry",
			{ "packages/a/tsdown.config.json": json({ entry: [intoRoot] }) },
			["refs-config"],
			`${target} (reserved), packages/a/tsdown.config.json (unsupported)`,
		],
		[
			"a module's entry",
			{
				"packages/a/tsdown.config.ts": `export default { entry: [${JSON.stringify(intoRoot)}] };\n`,
			},
			["G6", "refs-config"],
			`${target} (reserved), packages/a/tsdown.config.ts (unsupported)`,
		],
		[
			"a glob in an entry object",
			{ "packages/a/tsdown.config.json": json({ entry: { x: "../../spikes/*/src/index.ts" } }) },
			["refs-config"],
			"packages/a/tsdown.config.json (unsupported)",
		],
	] as const)("refuses %s naming the allowed root", async (_label, files, lines, names) => {
		const repo = built({ files });
		refusedWith(
			await gate(repo),
			lines.map((line) => LINE[line] ?? ""),
		);
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
	});

	it("refuses an entry that names an ignored file, as a leftover, without reading it", async () => {
		const rel = "packages/a/gen/x.ts";
		const repo = built({
			files: { "packages/a/tsdown.config.json": json({ entry: ["gen/x.ts"] }) },
			ignored: { [rel]: evil },
		});
		const forbidden = (open: string): boolean => open === rel;
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
	});

	it.each([
		["packages/a/tsdown.config.json", { outDir: "../../tools/verify" }],
		["packages/a/tsdown.config.json", { outDir: "../../.." }],
		["packages/a/tsdown.config.json", { outDir: "." }],
		["packages/a/tsdown.config.json", { outDir: "" }],
		["packages/a/tsdown.config.json", { outDir: "node_modules/x" }],
		["packages/a/tsdown.config.json", { outDir: "out/Node_Modules" }],
		["packages/a/tsdown.config.json", { outDir: ".git/x" }],
		["packages/a/tsdown.config.json", { outDir: "NODE_M~1/x" }],
		["packages/a/tsdown.config.json", { outDir: "/tmp/x" }],
		["packages/a/tsdown.config.json", { outDir: "C:x" }],
		["packages/a/tsdown.config.json", { outDir: 1 }],
		["packages/a/tsdown.config.json", [{ outDir: "dist" }, { outDir: "../b" }]],
		["packages/a/tsdown.config.json", { cwd: "src" }],
		["packages/a/tsdown.config.json", { cwd: "../..", outDir: "tools/verify" }],
		// Read from each package folder below it too, where tsdown would run and find it.
		["packages/tsdown.config.json", { outDir: "../b" }],
		["tsdown.config.json", { outDir: "../tools" }],
	] as const)(
		"refuses %s's %j: an outDir that leaves its package or a cwd",
		async (rel, config) => {
			const repo = built({ files: { [rel]: json(config) } });
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
			const ending = new RegExp(`: ${rel.replaceAll(".", "\\.")} \\((?:unsupported|outside)\\)$`);
			expect(await named(repo)).toMatch(ending);
		},
	);

	it("refuses an outDir with a link on the way, naming it", async () => {
		const files = { ...NO_EMIT, "packages/a/tsdown.config.json": json({ outDir: "out/lib" }) };
		const repo = built({ files });
		repo.link("packages/a/out", repo.outside, "junction");
		expect(await named(repo)).toMatch(/: packages\/a\/out\/lib \((?:link|redirect)\)$/);
	});

	it.each([
		[
			"ts",
			'import { defineConfig } from "tsdown";\n\nexport default defineConfig(() => ({ outDir: "../../tools/verify" }));\n',
		],
		["ts", 'import base from "./base.ts";\n\nexport default { ...base };\n'],
		["ts", 'const out = ["..", "..", "tools"].join("/");\n\nexport default { outDir: out };\n'],
		["ts", "export default { outDir: `../../tools` };\n"],
		["ts", 'export default { __proto__: { outDir: "../../tools/verify" } };\n'],
		["ts", 'export default { entry: ["src/index.ts"] };\nexport default {};\n'],
		["ts", 'import { build } from "tsdown";\n\nexport default build({});\n'],
		// JavaScript ends a // comment at U+2028 too, so the line after it runs.
		[
			"ts",
			'const config = { entry: ["src/index.ts"] };\n// x\u2028config.outDir = "../../tools/verify";\nexport default config;\n',
		],
		["cjs", 'module.exports = { entry: ["src/index.ts"] };\n'],
		["json", "[1]\n"],
		["json", '"src/index.ts"\n'],
		["json", "{ nope\n"],
	] as const)(
		"refuses a tsdown.config.%s that this check can't read as a literal config: %j",
		async (extension, text) => {
			const rel = `packages/a/tsdown.config.${extension}`;
			expect(await named(built({ files: { [rel]: text } }))).toBe(
				`${LINE["refs-config"]}: ${rel} (unsupported)`,
			);
		},
	);

	// A listed file past the text limit, which no check here reads and tsdown loads all the same. The
	// tripwire names a module or a package.json it can't read, but not a JSON config.
	const pastLimit = (text: string): string => `${text}${" ".repeat(TEXT_LIMIT)}\n`;
	const unreadable: readonly (readonly [string, string, readonly string[]])[] = [
		[
			"packages/a/tsdown.config.json",
			pastLimit('{ "outDir": "../../tools/verify" }'),
			["refs-config"],
		],
		[
			"packages/a/tsdown.config.mjs",
			`export default { outDir: "../../tools/verify" };\n//${"x".repeat(TEXT_LIMIT)}\n`,
			["G10a", "refs-config"],
		],
		[
			"packages/a/package.json",
			pastLimit(manifest({ tsdown: { outDir: "../../tools/verify" } }).trimEnd()),
			["G10a"],
		],
	];
	it.each(unreadable)(
		"refuses a listed %s past the text limit, a config this check can't read",
		async (rel, text, lines) => {
			const repo = built({ files: { [rel]: text } });
			refusedWith(
				await gate(repo),
				lines.map((line) => LINE[line] ?? ""),
			);
			if (lines.includes("refs-config")) {
				expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unreadable)`);
			} else passed(await gate(repo, { checks: ["refs-config"] }));
		},
	);

	it.each([
		[{ entry: [intoRoot] }, `packages/a/package.json (unsupported), ${target} (reserved)`],
		[{ fromVite: `../../${root}vite` }, "packages/a/package.json (unsupported)"],
		[{ outDir: "../../tools/verify" }, "packages/a/package.json (unsupported)"],
		[[{ entry: "src/index.ts" }, 1], "packages/a/package.json (unsupported)"],
	] as const)(
		"refuses a package.json tsdown field %#: naming the allowed root, an outDir that leaves the package, or not a config",
		async (field, names) => {
			const repo = built({ files: { "packages/a/package.json": manifest({ tsdown: field }) } });
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
		},
	);

	// A config refused with only refs-config's line, naming `rel` as unsupported.
	const unsupported = async (repo: TempRepo, rel: string): Promise<void> => {
		refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unsupported)`);
	};

	// A package.json's tsdown field is refused whatever it holds, under refs-config: no manifest field
	// shape takes it (lib/references.ts's FIELD_SHAPES). Each row below that sets one names its
	// manifest so, beside what its tsdown config names.
	const fieldManifest = "packages/a/package.json";
	const fieldNamed = `${fieldManifest} (unsupported)`;

	it("refuses a tsdown field that stays in its package, as any package.json tsdown field", async () => {
		const files = {
			[fieldManifest]: manifest({ tsdown: { entry: "src/index.ts", outDir: "dist" } }),
		};
		await unsupported(built({ files }), fieldManifest);
	});

	it("passes a config that sets every key this check reads, each in a form it reads", async () => {
		const config = {
			entry: { index: "src/index.ts", "cli/main": "src/index.ts" },
			format: ["esm", "cjs"],
			platform: "neutral",
			dts: true,
			unbundle: false,
			fixedExtension: false,
			outDir: "out/lib",
			clean: false,
		};
		passed(await gate(built({ files: { "packages/a/tsdown.config.json": json(config) } })));
	});

	// Any other key, from each place a config comes from. tsdown runs onSuccess through a shell after
	// the build, and copy writes a file anywhere from the package folder, over a listed module too:
	// here x.txt, which holds a require of the allowed root and which nothing reads.
	const sources: readonly (readonly [
		string,
		string,
		(config: Readonly<Record<string, unknown>>) => Readonly<Record<string, string>>,
	])[] = [
		[
			"a listed JSON config",
			"packages/a/tsdown.config.json",
			(config) => ({ "packages/a/tsdown.config.json": json(config) }),
		],
		[
			"the package.json tsdown field",
			"packages/a/package.json",
			(config) => ({ "packages/a/package.json": manifest({ tsdown: config }) }),
		],
		[
			"a defineConfig module",
			"packages/a/tsdown.config.ts",
			(config) => ({
				"packages/a/tsdown.config.ts": `import { defineConfig } from "tsdown";\n\nexport default defineConfig(${JSON.stringify(config)});\n`,
			}),
		],
	];
	const unread = `require(${JSON.stringify(intoRoot)});\n`;
	const keyed: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
		["onSuccess", { onSuccess: "node x.txt" }],
		["copy", { copy: [{ from: "x.txt", to: "src", rename: "index.ts" }] }],
		["an unknown key", { nope: 1 }],
	];
	it.each(
		keyed.flatMap(([key, set]) =>
			sources.map(
				([source, rel, files]) =>
					[key, source, rel, files({ entry: ["src/index.ts"], ...set })] as const,
			),
		),
	)("refuses %s in %s, by its name", async (_key, _source, rel, files) => {
		await unsupported(built({ files: { ...files, "packages/a/x.txt": unread } }), rel);
	});

	it.each([
		["exe", { outDir: "../../tools/verify" }],
		["alias", { x: "./x.txt" }],
		["tsconfig", "./weird.json"],
		["root", "src/a/b"],
		["envFile", "../../.env.x"],
		["workspace", true],
		["plugins", []],
		["hooks", {}],
	] as const)("refuses a listed config's %s key, whatever its value", async (key, value) => {
		const config = { entry: ["src/index.ts"], [key]: value };
		const rel = "packages/a/tsdown.config.json";
		await unsupported(built({ files: { [rel]: json(config) } }), rel);
	});

	it.each([
		{ format: { esm: { onSuccess: "node x.txt" } } },
		{ format: "esm,cjs" },
		{ platform: "deno" },
		{ dts: { tsgo: true } },
		{ dts: { generator: "oxc", tsconfig: "x.json" } },
		{ unbundle: "yes" },
		{ fixedExtension: 1 },
		{ entry: { "../../../tools/verify/x": "src/index.ts" } },
		{ entry: { "x/*": "src/*.ts" } },
		// An array of globs tsdown empties as well as outDir, here another package's file.
		{ clean: ["../b/vitest.config.ts"] },
		{ clean: "dist" },
		{ clean: 1 },
	])("refuses a key this check reads, with a value of another form: %j", async (config) => {
		const rel = "packages/a/tsdown.config.json";
		await unsupported(built({ files: { [rel]: json(config) } }), rel);
	});

	// A // comment that a lone carriage return ends hides the key after it from a reader that ends a
	// comment only at a line feed, where a reader that ends it at any line end takes that key: here
	// onSuccess, which tsdown runs through a shell. The config is refused as one this check can't read.
	it("refuses a listed JSON config with a key after a // comment that a carriage return ends, and passes it through a copy whose comment ends only at a line feed", async () => {
		const rel = "packages/a/tsdown.config.json";
		const files = {
			[rel]:
				'{\n\t"entry": ["src/index.ts"], // x\r\t"onSuccess": "node x.txt",\n\t"outDir": "dist"\n}\n',
			"packages/a/x.txt": unread,
		};
		await unsupported(built({ files }), rel);
		const ends =
			"\t\t\t\tconst end = jsLineEnd(text, at);\n\t\t\t\tif (LONE_END.test(text.slice(end, end + 2))) throw new Unparsable();\n\t\t\t\tat = Math.min(end + 1, text.length);";
		const lineFeed = await copyWith([
			{
				file: "tools/verify/reserved-tripwire.ts",
				from: ends,
				to: '\t\t\t\tconst end = text.indexOf("\\n", at);\n\t\t\t\tat = end < 0 ? text.length : end;',
			},
		]);
		passed(await gate(built({ files }), { library: lineFeed }));
	});

	// An entry object names the output files tsdown writes below outDir: a name holding a reserved
	// word is refused, as a string value naming one is, in a listed JSON config and in a defineConfig
	// module, where no other check reads these names; the tsdown field is refused as any is.
	it("refuses an entry object whose output name holds a reserved word", async () => {
		for (const name of [`${w}/index`, `cli/x-${w}`]) {
			for (const [, rel, files] of sources) {
				await unsupported(built({ files: files({ entry: { [name]: "src/index.ts" } }) }), rel);
			}
		}
		const plain = { "packages/a/tsdown.config.json": json({ entry: { "cli/x": "src/index.ts" } }) };
		passed(await gate(built({ files: plain })));
	});

	// tsdown empties its outDir before it builds, dist where a config names none, and finds what to
	// empty with a glob: an outDir that holds a tracked file, or holds a glob mark, is refused.
	const jsonConfig = "packages/a/tsdown.config.json";
	const tracked = { "packages/a/dist/x.js": "1;\n" };
	const emptied: readonly (readonly [string, string, Readonly<Record<string, string>>])[] = [
		["outDir src, which holds src/index.ts", jsonConfig, { [jsonConfig]: json({ outDir: "src" }) }],
		[
			"outDir dist, which holds a tracked file",
			jsonConfig,
			{ [jsonConfig]: json({ outDir: "dist" }), ...tracked },
		],
		[
			"a config without an outDir, beside a tracked dist/x.js",
			jsonConfig,
			{ [jsonConfig]: json({ entry: ["src/index.ts"] }), ...tracked },
		],
		[
			"a tsdown field without an outDir, beside a tracked dist/x.js",
			"packages/a/package.json",
			{ "packages/a/package.json": manifest({ tsdown: { entry: "src/index.ts" } }), ...tracked },
		],
		[
			"outDir @(src), a glob of an extglob naming src",
			jsonConfig,
			{ [jsonConfig]: json({ outDir: "@(src)" }) },
		],
		[
			"outDir dist[01], a glob of a class",
			jsonConfig,
			{ [jsonConfig]: json({ outDir: "dist[01]" }) },
		],
	];
	it.each(emptied)("refuses %s", async (_label, rel, files) => {
		await unsupported(built({ files }), rel);
	});

	it("passes an outDir that holds only an ignored file, which tsdown may empty", async () => {
		const files = { "packages/a/tsdown.config.json": json({ outDir: "dist" }) };
		passed(await gate(built({ files, ignored: { "packages/a/dist/x.js": "1;\n" } })));
	});

	// tsdown builds with its own defaults where nothing sets them: src/index.ts, from the folder a
	// package script runs it in, into dist, which it empties first. A script that runs tsdown with no
	// config and no tsdown field gets both, and each row must agree with an empty config, a config
	// whose entry is [] (which tsdown takes for none) and an empty field, which name what they refuse
	// in their own names; the field's manifest is named first, as any tsdown field's is.
	const index = "packages/a/src/index.ts";
	const defaulted: readonly (readonly [
		string,
		string,
		Readonly<Record<string, string>>,
		readonly string[],
	])[] = [
		["bare tsdown (no config, no tsdown field)", "packages/a/package.json", {}, []],
		["an empty listed config", jsonConfig, { [jsonConfig]: "{}\n" }, []],
		["a config whose entry is []", jsonConfig, { [jsonConfig]: json({ entry: [] }) }, []],
		[
			"an empty tsdown field",
			"packages/a/package.json",
			{ "packages/a/package.json": manifest({ tsdown: {} }) },
			[fieldNamed],
		],
	];

	it.each(defaulted.filter(([, , , field]) => field.length === 0))(
		"passes %s, beside a listed src/index.ts and no dist",
		async (_label, _rel, files) => {
			passed(await gate(built({ files })));
		},
	);

	it("refuses an empty tsdown field beside a listed src/index.ts and no dist, as any package.json tsdown field", async () => {
		const files = { [fieldManifest]: manifest({ tsdown: {} }) };
		await unsupported(built({ files }), fieldManifest);
	});

	it.each(defaulted)(
		"refuses %s beside a tracked dist/x.js, which tsdown empties",
		async (_label, rel, files) => {
			await unsupported(built({ files: { ...files, ...tracked } }), rel);
		},
	);

	it.each(defaulted)(
		"refuses %s with no src/index.ts, its own entry",
		async (_label, rel, files) => {
			await unsupported(built({ files, without: [index] }), rel);
		},
	);

	// No tsconfig include or test import reaches src/index.ts here, so tsdown's entry alone names it.
	it.each(defaulted)(
		"refuses %s with an ignored src/index.ts, as a leftover, without reading it",
		async (_label, _rel, files, field) => {
			const repo = built({
				files: { ...files, "packages/a/tsconfig.json": '{ "include": ["lib/**/*.ts"] }\n' },
				without: [index, "packages/a/test/a.test.ts"],
				ignored: { [index]: evil },
			});
			const forbidden = (open: string): boolean => open === index;
			const stop = field.length > 0 ? STOP_LINE : LEFTOVER_STOP_LINE;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [index], stop);
			const names = [...field, `${index} (unlisted)`].join(", ");
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
		},
	);

	it.each(defaulted)(
		"refuses %s with a folder named src/index.ts, naming it",
		async (_label, _rel, files, field) => {
			const repo = built({
				files: { ...files, [`${index}/index.js`]: "export {};\n" },
				without: [index, "packages/a/test/a.test.ts"],
			});
			refusedWith(await gate(repo), [LINE["refs-config"] ?? ""]);
			const names = [...field, `${index} (dir)`].join(", ");
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
		},
	);

	// An empty array of configs, which tsdown builds as one empty config, is refused in each of those
	// trees, and still held as that config: each names what the empty config names there too.
	const unreadIndex = {
		files: { "packages/a/tsconfig.json": '{ "include": ["lib/**/*.ts"] }\n' },
		without: [index, "packages/a/test/a.test.ts"],
		ignored: { [index]: evil },
	};
	const emptyArrayTrees: readonly (readonly [string, Fixture, readonly string[]])[] = [
		["beside a listed src/index.ts and no dist", {}, []],
		["beside a tracked dist/x.js", { files: tracked }, []],
		["with no src/index.ts", { without: [index] }, []],
		["with an ignored src/index.ts, without reading it", unreadIndex, [`${index} (unlisted)`]],
		[
			"with a folder named src/index.ts",
			{
				files: { [`${index}/index.js`]: "export {};\n" },
				without: [index, "packages/a/test/a.test.ts"],
			},
			[`${index} (dir)`],
		],
	];
	it.each(emptyArrayTrees)("refuses an empty array of configs %s", async (_label, tree, also) => {
		const repo = built({ ...tree, files: { ...tree.files, [jsonConfig]: "[]\n" } });
		const unread = tree.ignored !== undefined;
		const forbidden = (open: string): boolean => unread && open === index;
		const leftovers = unread ? [index] : [];
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], leftovers, STOP_LINE);
		const names = [`${jsonConfig} (unsupported)`, ...also].join(", ");
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
	});

	// src/index.ts is placed whatever else the config holds: here beside a key this check refuses.
	it("refuses a config whose entry is [] beside an unknown key, naming its ignored src/index.ts too", async () => {
		const files = { ...unreadIndex.files, [jsonConfig]: json({ entry: [], nope: 1 }) };
		const repo = built({ ...unreadIndex, files });
		const forbidden = (open: string): boolean => open === index;
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [index], STOP_LINE);
		const names = `${jsonConfig} (unsupported), ${index} (unlisted)`;
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
	});

	it("passes a config that names an entry, with no src/index.ts, which tsdown then doesn't build", async () => {
		const files = { [jsonConfig]: json({ entry: ["src/b.ts"] }) };
		passed(await gate(built({ files, without: [index] })));
	});

	it.each([[[]], [{}]])(
		"refuses an entry of %j with no src/index.ts, which tsdown takes for none",
		async (empty) => {
			const files = { [jsonConfig]: json({ entry: empty }) };
			await unsupported(built({ files, without: [index] }), jsonConfig);
		},
	);

	it("holds a root script's tsdown to its own entry in the root", async () => {
		const files = { "package.json": rootManifest({ pack: "tsdown" }) };
		await unsupported(built({ files }), "package.json");
		passed(await gate(built({ files: { ...files, "src/index.ts": "export {};\n" } })));
	});

	// tsdown takes the file -c or --config names, of any name, for its one config and builds from that
	// file's folder; for a folder named there, it looks for its config from that folder; under
	// --no-config it reads none. A package script runs tsdown alone, so each is refused, naming a
	// config this check reads too, where the same tree passes with tsdown alone.
	it.each([
		"tsdown -c tsdown.config.json",
		"tsdown --config tsdown.config.json",
		"tsdown --config=tsdown.config.json",
		"tsdown -c tsdown.config",
		"tsdown --config tsdown.config",
		"tsdown --config=tsdown.config",
		"tsdown -c build.mjs",
		"tsdown --config=build.mjs",
		"tsdown -c ../..",
		"tsdown --no-config",
	])("refuses a package script %j, which names tsdown's config or drops it", async (build) => {
		const tree = (script: string): TempRepo =>
			built({
				files: {
					"packages/a/package.json": manifest({ scripts: { build: script } }),
					[jsonConfig]: json({ entry: ["src/index.ts"] }),
					"packages/a/tsdown.config": json({ outDir: "../../tools/verify" }),
					"packages/a/build.mjs": 'export default { outDir: "../../tools/verify" };\n',
				},
			});
		passed(await gate(tree("tsdown")));
		const repo = tree(build);
		refusedWith(await gate(repo), [LINE["command-shadows"] ?? ""]);
		const checks: readonly GateCheck[] = ["command-shadows"];
		const lines = uncounted(shown(await gate(repo, { names: true, checks })));
		expect(lines).toEqual([`${LINE["command-shadows"]}: packages/a/package.json (unsupported)`]);
	});

	// tsdown looks for a config of its names from the folder it runs in up through each folder above
	// it, before it reads the package.json's tsdown field there, and takes the first it finds. It
	// resolves that config's entry and outDir from the folder it runs in, not the config's own. Each
	// config at or above a package folder is held as that package's, from the package folder: the
	// nearest one tsdown takes, and any past it.
	const main = "packages/a/src/main.ts";
	const unreached = { "packages/a/tsconfig.json": '{ "include": ["lib/**/*.ts"] }\n' };
	it.each([
		["the root's", { "tsdown.config.json": json({ entry: ["src/main.ts"] }) }, []],
		[
			"the root's module",
			{ "tsdown.config.mts": 'export default { entry: ["src/main.ts"] };\n' },
			[],
		],
		[
			"an upper-case one in the root",
			{ "TSDOWN.CONFIG.JSON": json({ entry: ["src/main.ts"] }) },
			[],
		],
		[
			"the packages folder's",
			{ "packages/tsdown.config.json": json({ entry: ["src/main.ts"] }) },
			[],
		],
		[
			"the root's, past the package's own tsdown field",
			{
				"tsdown.config.json": json({ entry: ["src/main.ts"] }),
				"packages/a/package.json": manifest({ tsdown: { entry: "src/index.ts" } }),
			},
			[fieldNamed],
		],
		[
			"the root's, past a nearer one",
			{
				"tsdown.config.json": json({ entry: ["src/main.ts"] }),
				"packages/tsdown.config.json": json({ entry: ["src/index.ts"] }),
			},
			[],
		],
	] as const)(
		"refuses %s config, whose entry names the package's ignored src/main.ts, without reading it",
		async (_label, files, field) => {
			const repo = built({ files: { ...files, ...unreached }, ignored: { [main]: evil } });
			const forbidden = (open: string): boolean => open === main;
			const stop = field.length > 0 ? STOP_LINE : LEFTOVER_STOP_LINE;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [main], stop);
			const names = [...field, `${main} (unlisted)`].join(", ");
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
		},
	);

	it("refuses a root config whose outDir, read from the package folder, holds a tracked file there", async () => {
		const files = { "tsdown.config.json": json({ entry: ["src/index.ts"], outDir: "out" }) };
		passed(await gate(built({ files })));
		await unsupported(
			built({ files: { ...files, "packages/a/out/x.js": "1;\n" } }),
			"tsdown.config.json",
		);
	});

	it("refuses a root config that sets no entry, where the package that runs tsdown has no src/index.ts", async () => {
		const files = { "tsdown.config.json": json({ outDir: "dist" }) };
		passed(await gate(built({ files })));
		await unsupported(built({ files, without: [index] }), "tsdown.config.json");
	});

	// tsdown calls a config module's default export that is a function, with its own options and
	// context, and builds what it returns; it stops at a function among an array's configs. No form
	// tsdownModule reads is a function, so each is refused as one it doesn't read.
	it.each([
		'export default () => ({ entry: ["src/index.ts"] });\n',
		'export default function () {\n\treturn { entry: ["src/index.ts"] };\n}\n',
		'export default async () => [{ entry: ["src/index.ts"] }];\n',
		'import { defineConfig } from "tsdown";\n\nexport default defineConfig(function () {\n\treturn { entry: ["src/index.ts"] };\n});\n',
		'const config = () => ({ entry: ["src/index.ts"] });\n\nexport default config;\n',
		'export default [{ entry: ["src/index.ts"] }, () => ({ entry: ["src/index.ts"] })];\n',
	])("refuses a tsdown.config.ts whose default export is or holds a function: %j", async (text) => {
		const rel = "packages/a/tsdown.config.ts";
		await unsupported(built({ files: { [rel]: text } }), rel);
	});

	// An array of configs, from each place a config comes from: tsdown builds each config of it as it
	// would build that config alone, so each is held; anything else among them, and an empty array,
	// is refused.
	const arrayed: readonly (readonly [
		string,
		string,
		(configs: readonly unknown[]) => Readonly<Record<string, string>>,
		readonly string[],
	])[] = [
		["a listed JSON config", jsonConfig, (configs) => ({ [jsonConfig]: json(configs) }), []],
		[
			"a module",
			"packages/a/tsdown.config.mts",
			(configs) => ({
				"packages/a/tsdown.config.mts": `export default ${JSON.stringify(configs)};\n`,
			}),
			[],
		],
		[
			"a defineConfig module",
			"packages/a/tsdown.config.ts",
			(configs) => ({
				"packages/a/tsdown.config.ts": `import { defineConfig } from "tsdown";\n\nexport default defineConfig(${JSON.stringify(configs)});\n`,
			}),
			[],
		],
		[
			"the package.json tsdown field",
			"packages/a/package.json",
			(configs) => ({ "packages/a/package.json": manifest({ tsdown: configs }) }),
			[fieldNamed],
		],
	];
	const withIndex = (second: unknown): readonly unknown[] => [{ entry: ["src/index.ts"] }, second];
	const twoHeld = withIndex({ entry: ["src/b.ts"], outDir: "out" });

	it.each(arrayed.filter(([, , , field]) => field.length === 0))(
		"passes two configs in %s, each held",
		async (_label, _rel, files) => {
			passed(await gate(built({ files: files(twoHeld) })));
		},
	);

	it("refuses two configs in the package.json tsdown field, each held, as any package.json tsdown field", async () => {
		const files = { [fieldManifest]: manifest({ tsdown: twoHeld }) };
		await unsupported(built({ files }), fieldManifest);
	});

	it.each(arrayed)(
		"refuses two configs in %s, the second naming an ignored entry, without reading it",
		async (_label, _rel, files, field) => {
			const repo = built({
				files: { ...files(withIndex({ entry: ["src/main.ts"] })), ...unreached },
				ignored: { [main]: evil },
			});
			const forbidden = (open: string): boolean => open === main;
			const stop = field.length > 0 ? STOP_LINE : LEFTOVER_STOP_LINE;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [main], stop);
			const names = [...field, `${main} (unlisted)`].join(", ");
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${names}`);
		},
	);

	it.each(
		arrayed.flatMap(([label, rel, files]) =>
			[1, null, "src/index.ts", [{ entry: ["src/index.ts"] }]].map(
				(second) => [label, JSON.stringify(second), rel, files(withIndex(second))] as const,
			),
		),
	)(
		"refuses an array of configs in %s holding %s beside a config",
		async (_label, _second, rel, files) => {
			await unsupported(built({ files }), rel);
		},
	);

	it.each(arrayed)(
		"refuses an empty array of configs in %s, beside a listed src/index.ts and no dist",
		async (_label, rel, files) => {
			await unsupported(built({ files: files([]) }), rel);
		},
	);

	// An entry is placed, or refused: tsdown globs it as tinyglobby reads it, and opens a path
	// Windows trims or reads as a stream as another file.
	it.each([
		"src/index.ts:x",
		"gen/x.ts.",
		"node_modules/x/index.ts",
		"src/**/*.ts",
		"{src,gen}/*.ts",
		"*/index.ts",
		"src/[ab].ts",
		"!src/b.ts",
	])("refuses an entry %s, which this check can't place", async (item) => {
		const rel = "packages/a/tsdown.config.json";
		const ignored = { "packages/a/gen/x.ts": evil };
		const forbidden = (open: string): boolean => open === "packages/a/gen/x.ts";
		const repo = built({ files: { [rel]: json({ entry: ["src/index.ts", item] }) }, ignored });
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""]);
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unsupported)`);
	});

	it("refuses an entry glob that matches an ignored file, as a leftover, without reading it", async () => {
		const rel = "packages/a/gen/x.ts";
		const repo = built({
			files: {
				"packages/a/tsdown.config.json": json({ entry: ["gen/*.ts"] }),
				"packages/a/gen/y.ts": "export {};\n",
			},
			ignored: { [rel]: evil },
		});
		const forbidden = (open: string): boolean => open === rel;
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
		expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${rel} (unlisted)`);
	});

	// tinyglobby reads a whole ** part as any depth of folders: src/** builds src/sub/evil.ts, below
	// the one folder a glob's last part is matched in here, and ** every file below the package. Any
	// last part holding ** is refused.
	it.each([
		["src/**", "packages/a/src/sub/evil.ts"],
		["**", "packages/a/sub/evil.ts"],
		["src/b**.ts", "packages/a/src/sub/b.ts"],
	])(
		"refuses an entry %s, a last part holding **, without reading %s one folder down",
		async (item, rel) => {
			const config = "packages/a/tsdown.config.json";
			const repo = built({
				files: {
					[config]: json({ entry: [item] }),
					"packages/a/tsconfig.json": '{ "include": ["lib/**/*.ts"] }\n',
				},
				ignored: { [rel]: evil },
			});
			const forbidden = (open: string): boolean => open === rel;
			refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""]);
			expect(await named(repo)).toBe(`${LINE["refs-config"]}: ${config} (unsupported)`);
		},
	);

	it("lets an ignored tsdown config through once tsdown's config names aren't looked for", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "if (TSDOWN_CONFIG.test(baseOf(rel))) candidates.file(rel);",
				to: "void rel;",
			},
		]);
		const rel = "packages/a/tsdown.config.ts";
		const repo = built({ ignored: { [rel]: evil } });
		const forbidden = (open: string): boolean => open === rel;
		refusedWith(await gate(repo, { forbidden }), [LINE["refs-config"] ?? ""], [rel]);
		passed(await gate(repo, { library: copy, forbidden }));
	});
});

// Vite reads .env, .env.local, .env.<mode> and .env.<mode>.local from envDir, each name joined on
// with path.join, and puts each value whose name starts with envPrefix in the test processes'
// environment. A runner config sets mode, Vitest's test.mode, envDir and envPrefix only as literals
// the gate holds: a mode with no path separator and no .., an envDir at or below its folder that
// holds a listed file, outside node_modules, and envPrefix VITE_, alone or as an array's one item.
// No tree here holds an .env file outside node_modules, or a folder named like one, which the file
// rule refuses by its name: each is refused under refs-modules alone, naming the config.
describe("Vite's env settings in a runner config", () => {
	const config = "packages/a/vitest.config.ts";
	// A package config that keeps the shared factory's config whole, `top` beside it and `test` in its
	// test settings.
	const keeping = (top: string, test = ""): Fixture => ({
		files: {
			[config]: `import { vitestConfig } from "../../vitest.shared.ts";\nconst base = vitestConfig();\nexport default { ...base, ${top}test: { ...base.test${test} } };\n`,
		},
	});
	const vars = "e2e/vars";
	const unread = (rel: string): boolean =>
		rel === vars || /(?:^|\/)(?:gen|node_modules)\//i.test(rel) || /(?:^|\/)\.env/i.test(rel);
	const named = `${LINE["refs-modules"]}: ${config} (unsupported)`;
	const imports = "tools/verify/lib/imports.ts";
	const references = "tools/verify/lib/references.ts";
	const modeRule = {
		file: imports,
		from: 'if (key === "mode" && !plainMode(tokens, found, start, end)) {',
		to: "if (false) {",
	};
	const prefixRule = {
		file: imports,
		from: "return items.length === 1 && items.every(vite);",
		to: "return true;",
	};
	const folderRule = {
		file: references,
		from: 'if (key === "envDir" && !listedFolder(input, rel)) candidates.refuse(file, "unsupported");',
		to: "",
	};
	const belowRule = {
		file: references,
		from: 'if (rel === null || (!below && rel !== dir) || (key === "outDir" && !below)) {',
		to: "if (rel === null) {",
	};
	const segmentRules = [
		{
			file: references,
			from: "const unwalked = parts.some((part) => UNFOLLOWED.has(anyCase(part, input.platform)));",
			to: "const unwalked = false;",
		},
		{
			file: references,
			from: "if (trimmed || resolved.some((part) => UNFOLLOWED.has(fold(part, platform)))) return null;",
			to: "if (trimmed) return null;",
		},
	];
	// The rule that keeps the shared factory's config whole, which also refuses a config changed once it
	// is built, and one merged with anything but an object literal.
	const wholeRule = {
		file: references,
		from: 'if (started && !factoryKept(input, file, text, "default", 0)) {',
		to: "if (false) {",
	};
	const groupStep = {
		file: imports,
		from: 'else if (isPunct(before, "(") && isPunct(next, ")") && opensValue(tokens, start - 1)) {',
		to: "else if (false) {",
	};
	const useRule = {
		file: imports,
		from: 'const used = (word === "envPrefix" || word === "envDir") && !keyed.has(k);',
		to: "const used = false;",
	};
	const memberRule = {
		file: imports,
		from: 'if (token.type === "name" && memberDot(tokens, k - 1) && assigns(tokens, next)) {',
		to: "if (false) {",
	};
	const assignRule = {
		file: imports,
		from: '"defineProperties", "fromEntries", "assign"],',
		to: '"defineProperties", "fromEntries"],',
	};
	const writeRules = [
		wholeRule,
		{
			file: imports,
			from: "if (target || (equals ? word || after > end + 1 : changed)) {",
			to: "if (false) {",
		},
	];
	const withRules = [
		wholeRule,
		{
			file: imports,
			from: 'const scoped = isName(token, "with") && !member && isPunct(tokens[k + 1], "(");',
			to: "const scoped = false;",
		},
		{ file: imports, from: 'if (withStatement(tokens, k)) report("with", k);', to: "" },
	];
	const groupByRule = { file: imports, from: '\t"groupBy",\n', to: "" };
	const exportRule = {
		file: imports,
		from: 'const exported = word === "mode" && !member && !keyed.has(k) && exports;',
		to: "const exported = false;",
	};
	const trackedRule = {
		file: references,
		from: "(listed) => input.tracked(listed) && fold(listed, input.platform).startsWith(folder),",
		to: "(listed) => fold(listed, input.platform).startsWith(folder),",
	};
	const typesRule = {
		file: imports,
		from: "const types = typePositions(tokens);",
		to: "const types = new Uint8Array(tokens.length);",
	};
	// A package config that keeps the shared factory's config whole, `top` beside it, and changes it
	// with `statements` before it exports it.
	const changing = (statements: string, top = ""): Fixture => ({
		files: {
			[config]: keepsFactory(
				"",
				top,
				(value) => `const settings = ${value};\n${statements}\nexport default settings;\n`,
			),
		},
	});
	// A package config that merges `value` into the shared factory's config, `top` before it.
	const merging = (value: string, top = ""): string =>
		`import { mergeConfig } from "vitest/config";\nimport { vitestConfig } from "../../vitest.shared.ts";\n${top}export default mergeConfig(vitestConfig(), ${value});\n`;
	// An object whose mode is set once it is built.
	const tier = 'const tier: Record<string, string> = {};\ntier.mode = "x/vars";\n';
	const nodeModules: Fixture = {
		files: keeping('envDir: "node_modules/pkg", ').files,
		ignored: { "packages/a/node_modules/pkg/.env": "NODE_OPTIONS=--import=./gen/x.mjs\n" },
	};
	const ignoredFolder: Fixture = {
		files: keeping('envDir: "gen", ').files,
		ignored: { "packages/a/gen/vars": "VITE_X=1\n" },
	};
	// Each tree, and the rule whose copy without it lets the tree through.
	const refusedTrees: readonly (readonly [string, Fixture, readonly LibraryChange[]])[] = [
		["mode x/vars", keeping('mode: "x/vars", '), [modeRule]],
		["test.mode x/vars", keeping("", ', mode: "x/vars"'), [modeRule]],
		[
			"mode x/../../../e2e/vars, which reads the listed e2e/vars",
			{
				files: {
					...keeping('mode: "x/../../../e2e/vars", ').files,
					[vars]: "VITE_X=1\n",
				},
			},
			[modeRule],
		],
		["mode x\\vars", keeping('mode: "x\\\\vars", '), [modeRule]],
		["mode a..b", keeping('mode: "a..b", '), [modeRule]],
		["mode x/ + vars", keeping('mode: "x/" + "vars", '), [modeRule]],
		[
			"a mode a constant holds",
			{
				files: {
					[config]: `import { vitestConfig } from "../../vitest.shared.ts";\nconst tier = "x/vars";\nconst base = vitestConfig();\nexport default { ...base, mode: tier, test: { ...base.test } };\n`,
				},
			},
			[modeRule],
		],
		["envDir ../.. from a config below the root", keeping('envDir: "../..", '), [belowRule]],
		["envPrefix [VITE_, NODE_]", keeping('envPrefix: ["VITE_", "NODE_"], '), [prefixRule]],
		["envPrefix APP_", keeping('envPrefix: "APP_", '), [prefixRule]],
		["envPrefix [VITE_, APP_]", keeping('envPrefix: ["VITE_", "APP_"], '), [prefixRule]],
		["envPrefix an empty string", keeping('envPrefix: "", '), [prefixRule]],
		["envDir node_modules/pkg, an .env there", nodeModules, [...segmentRules, folderRule]],
		["envDir gen, an ignored folder", ignoredFolder, [folderRule]],
		["envDir gen, a missing folder", keeping('envDir: "gen", '), [folderRule]],
		[
			"envDir sub, a folder whose only file is untracked",
			{ ...keeping('envDir: "sub", '), untracked: { "packages/a/sub/x.txt": "x\n" } },
			[trackedRule],
		],
		[
			"mode deleted through parentheses",
			changing("delete (settings.mode);"),
			[wholeRule, groupStep],
		],
		[
			"envPrefix [VITE_] with NODE_ pushed onto it",
			changing('settings.envPrefix.push("NODE_");', 'envPrefix: ["VITE_"], '),
			[wholeRule, useRule],
		],
		[
			"envPrefix [VITE_] spliced to NODE_",
			changing('settings.envPrefix.splice(0, 1, "NODE_");', 'envPrefix: ["VITE_"], '),
			[wholeRule, useRule],
		],
		[
			"envPrefix [VITE_] through an alias that pushes NODE_",
			changing(
				'const prefixes = settings.envPrefix;\nprefixes.push("NODE_");',
				'envPrefix: ["VITE_"], ',
			),
			[wholeRule, useRule],
		],
		[
			"envPrefix [VITE_] spread into a list with NODE_",
			changing(
				'const prefixes = [...settings.envPrefix, "NODE_"];\nvoid prefixes;',
				'envPrefix: ["VITE_"], ',
			),
			[wholeRule, useRule],
		],
		[
			"envPrefix [VITE_] through Object.values",
			changing(
				"for (const prefix of Object.values(settings.envPrefix)) void prefix;",
				'envPrefix: ["VITE_"], ',
			),
			[wholeRule, useRule],
		],
		[
			"envDir . through an alias",
			changing("const dir = settings.envDir;\nvoid dir;", 'envDir: ".", '),
			[wholeRule, useRule],
		],
		[
			"mode set once the config is built",
			changing('settings.mode = "x/vars";'),
			[wholeRule, memberRule],
		],
		[
			"mode set on an object Object.assign copies into the config",
			changing(`${tier}Object.assign(settings, tier);`),
			[wholeRule, memberRule, assignRule],
		],
		[
			"mode set on an object spread into the config",
			{ files: { [config]: merging("{ ...tier }", tier) } },
			[wholeRule, memberRule],
		],
		["mode += a path once the config is built", changing('settings.mode += "x/vars";'), writeRules],
		[
			"test.mode += a path once the config is built",
			changing('settings.test.mode += "x/vars";'),
			writeRules,
		],
		[
			"envDir . += a path once the config is built",
			changing('settings.envDir += "x/vars";', 'envDir: ".", '),
			[...writeRules, useRule],
		],
		[
			"envPrefix VITE_ += NODE_ once the config is built",
			changing('settings.envPrefix += ",NODE_";', 'envPrefix: "VITE_", '),
			[...writeRules, useRule],
		],
		[
			"mode += a path through a key in brackets",
			changing('settings["mode"] += "x/vars";'),
			writeRules,
		],
		["mode written through parentheses", changing('(settings.mode) = "x/vars";'), writeRules],
		[
			"test.mode written through a cast",
			changing('(settings.test.mode as string) = "x/vars";'),
			writeRules,
		],
		["mode written past a non-null assertion", changing('settings.mode! = "x/vars";'), writeRules],
		["mode updated by ++", changing("settings.mode++;"), writeRules],
		["mode set by an array destructuring", changing('[settings.mode] = ["x/vars"];'), writeRules],
		[
			"test.mode set by an object destructuring",
			changing('({ tier: settings.test.mode } = { tier: "x/vars" });'),
			writeRules,
		],
		["mode set by a for-of head", changing('for (settings.mode of ["x/vars"]);'), writeRules],
		["mode set by a for-in head", changing('for (settings.mode in { "x/vars": 1 });'), writeRules],
		["mode set in a with statement", changing('with (settings) mode = "x/vars";'), withRules],
		[
			"mode from Object.groupBy merged into the config",
			{ files: { [config]: merging('Object.groupBy(["x/vars"], () => "mode")') } },
			[wholeRule, groupByRule],
		],
		[
			"a mode a module exports, merged into the config as its namespace",
			{
				files: {
					[config]: merging("tiers", 'import * as tiers from "./tiers.ts";\n'),
					"packages/a/tiers.ts": 'export const mode = "x/vars";\n',
				},
			},
			[wholeRule, exportRule],
		],
		[
			"a mode a module exports by a clause, merged into the config as its namespace",
			{
				files: {
					[config]: merging("tiers", 'import * as tiers from "./tiers.ts";\n'),
					"packages/a/tiers.ts": 'const tier = "x/vars";\nexport { tier as mode };\n',
				},
			},
			[wholeRule, exportRule],
		],
		[
			"a mode in the value of a declaration a type annotates",
			{
				files: {
					[config]: keepsFactory("", "", "const c: { mode: string } = { mode: x };\nvoid c;\n"),
				},
			},
			[modeRule],
		],
	];

	it.each(refusedTrees)(
		"refuses %s under refs-modules alone, naming the config, never reading a file there",
		async (_label, tree) => {
			const repo = fixture(tree);
			refusedWith(await gate(repo, { forbidden: unread }), [LINE["refs-modules"] ?? ""]);
			expect(uncounted(shown(await gate(repo, { names: true, forbidden: unread })))).toEqual([
				named,
			]);
		},
	);

	it.each(refusedTrees)(
		"lets %s through a copy without the rule that refuses it",
		async (_label, tree, rules) => {
			passed(await gate(fixture(tree), { forbidden: unread, library: await copyWith(rules) }));
		},
	);

	it("refuses each config that is changed or merged once it is built through a copy without the rule that keeps the shared factory's config whole, by its setting's own rule", async () => {
		const library = await copyWith([wholeRule]);
		for (const [label, tree, rules] of refusedTrees) {
			if (!rules.includes(wholeRule)) continue;
			const run = await gate(fixture(tree), { names: true, forbidden: unread, library });
			expect([label, uncounted(shown(run))]).toEqual([label, [named]]);
		}
	});

	// The same settings set by Object.assign or brought in by a spread. Two more rules refuse each: the
	// one on assign, and the one that keeps the shared factory's config whole. Through a copy without
	// those two, the value's own rule still refuses it, and it passes once that goes too.
	const assigned = (target: string, settings: string): Fixture =>
		changing(`Object.assign(${target}, { ${settings} });`);
	const spread = (settings: string, test = ""): Fixture => ({
		files: {
			[config]: keepsFactory(
				test,
				test === "" ? "...more, " : "",
				`const more = { ${settings} };\n`,
			),
		},
	});

	it.each<[string, Fixture, LibraryChange]>([
		["mode set by Object.assign", assigned("settings", 'mode: "x/vars"'), modeRule],
		["test.mode set by Object.assign", assigned("settings.test", 'mode: "x/vars"'), modeRule],
		["envDir set by Object.assign", assigned("settings", 'envDir: "../.."'), belowRule],
		[
			"envPrefix set by Object.assign",
			assigned("settings", 'envPrefix: ["VITE_", "NODE_"]'),
			prefixRule,
		],
		["mode from a spread", spread('mode: "x/vars"'), modeRule],
		["test.mode from a spread", spread('mode: "x/vars"', "...more"), modeRule],
		["envDir from a spread", spread('envDir: "../.."'), belowRule],
		["envPrefix from a spread", spread('envPrefix: ["VITE_", "NODE_"]'), prefixRule],
	])("refuses %s, by its value's own rule too", async (_label, tree, rule) => {
		refusedWith(await gate(fixture(tree), { forbidden: unread }), [LINE["refs-modules"] ?? ""]);
		const others = [assignRule, wholeRule];
		const library = await copyWith(others);
		const run = await gate(fixture(tree), { names: true, forbidden: unread, library });
		expect(uncounted(shown(run))).toEqual([named]);
		const without = await copyWith([...others, rule]);
		passed(await gate(fixture(tree), { forbidden: unread, library: without }));
	});

	// node_modules is a segment no walk enters, and git leaves this one out: the ignored-folder rule
	// refuses it too, past both segment rules.
	it("refuses envDir node_modules/pkg through a copy without both node_modules rules", async () => {
		const copy = await copyWith(segmentRules);
		const run = await gate(fixture(nodeModules), { names: true, forbidden: unread, library: copy });
		expect(uncounted(shown(run))).toEqual([named]);
	});

	// TypeScript's types set no key: each typed config passes, and a copy that reads types refuses it.
	const typed: readonly (readonly [string, Fixture])[] = [
		[
			"mode typed in the config function's parameter",
			{
				files: {
					[config]: keepsFactory(
						"",
						"",
						(value) =>
							`export default function config(env: { mode: string }) {\n\tvoid env;\n\treturn ${value};\n}\n`,
					),
				},
			},
		],
		[
			"an interface's envPrefix member",
			{
				files: {
					[config]: keepsFactory("", "", "interface Settings {\n\tenvPrefix: string[];\n}\n\n"),
				},
			},
		],
	];

	it.each(typed)("passes %s", async (_label, tree) => {
		passed(await gate(fixture(tree), { forbidden: unread }));
	});

	it.each(typed)("refuses %s through a copy that reads types", async (_label, tree) => {
		const library = await copyWith([typesRule]);
		const run = await gate(fixture(tree), { names: true, forbidden: unread, library });
		expect(uncounted(shown(run))).toEqual([named]);
	});

	it.each([
		["mode test and test.mode heavy, the tiers' own", keeping('mode: "test", ', ', mode: "heavy"')],
		["envDir false, the shared factory's", keeping("envDir: false, ")],
		["envDir ., the config's own folder", keeping('envDir: ".", ')],
		["envDir sub/.., the config's own folder", keeping('envDir: "sub/..", ')],
		[
			"envDir sub, a folder that holds a listed file",
			{ files: { ...keeping('envDir: "sub", ').files, "packages/a/sub/x.txt": "x\n" } },
		],
		["envPrefix VITE_", keeping('envPrefix: "VITE_", ')],
		["envPrefix [VITE_]", keeping('envPrefix: ["VITE_"], ')],
		[
			"a read of the config function's env.mode, as the spike configs make",
			{
				files: {
					[config]: keepsFactory(
						"fileParallelism: false",
						"",
						(value) =>
							`export default function config(env) {\n\tif (env.mode !== "heavy") return base;\n\treturn ${value};\n}\n`,
					),
				},
			},
		],
	] as const)("passes %s", async (_label, tree) => {
		passed(await gate(fixture(tree), { forbidden: unread }));
	});
});

describe("a slash that starts a line", () => {
	// A line break after a declaration with no value, a type or an import's specifier may end the
	// statement, so that a slash starting the next line starts a regular expression; read as a
	// division, the line hides its import in a string.
	const SPELLINGS = [
		"let z",
		"let z: string",
		"var a, b",
		"type T = string",
		"type N = 1",
		"type U = `u`",
		'import "./b.ts"',
		"let v: void",
	];
	const hides = (before: string, specifier: string): string =>
		`${before}\n/'/; import("${specifier}"); '/';\n`;
	// An ignored file outside every tsconfig's include, which the gate never opens.
	const GEN = { "gen/x.ts": "export const x = 1;\n" };
	const unread = { forbidden: (rel: string) => rel === "gen/x.ts" };
	const OPEN = [LINE.G10a ?? "", LINE["refs-modules"] ?? ""];

	it.each(SPELLINGS)(
		"refuses a module, a test file and a helper whose line after %s hides an import",
		async (before) => {
			for (const file of ["packages/a/src/hidden.ts", "packages/a/src/hidden.test.ts"]) {
				const files = { [file]: hides(before, "../../../gen/x.ts") };
				const run = await gate(fixture({ files, ignored: GEN }), unread);
				expect([file, uncounted(shown(run))]).toEqual([file, OPEN]);
				refusedWith(run, OPEN);
			}
			const helper = hides(before, `../../../${root}src/index.ts`);
			const run = await gate(fixture({ untracked: { "packages/a/src/helper.ts": helper } }));
			refusedWith(run, OPEN);
			expect(run.opens.some(inHeld)).toBe(false);
		},
	);

	// The line breaks the rows above leave to the scanner's own rows, after one spelling.
	const BREAKS: readonly (readonly [string, string])[] = [
		["a block comment that holds the line break", " /*\n*/ "],
		["a block comment before the line break", " /* c */\n"],
		["a line comment ended by CR", " // c\r"],
		["U+2028", "\u2028"],
	];

	it.each(BREAKS)(
		"refuses a module, a test file and a helper whose line after let z and %s hides an import",
		async (_label, lineBreak) => {
			const broken = (specifier: string): string =>
				`let z${lineBreak}/'/; import("${specifier}"); '/';\n`;
			for (const file of ["packages/a/src/hidden.ts", "packages/a/src/hidden.test.ts"]) {
				const files = { [file]: broken("../../../gen/x.ts") };
				const run = await gate(fixture({ files, ignored: GEN }), unread);
				expect([file, uncounted(shown(run))]).toEqual([file, OPEN]);
				refusedWith(run, OPEN);
			}
			const helper = broken(`../../../${root}src/index.ts`);
			const run = await gate(fixture({ untracked: { "packages/a/src/helper.ts": helper } }));
			refusedWith(run, OPEN);
			expect(run.opens.some(inHeld)).toBe(false);
		},
	);

	it("reads the import after a semicolon, and divisions and regular expressions on their lines, as before", async () => {
		const shown = hides("let z;", "../../../gen/x.ts");
		const files = { "packages/a/src/shown.ts": shown };
		const run = await gate(fixture({ files, ignored: GEN }), unread);
		refusedWith(run, [LINE["refs-modules"] ?? ""], ["gen/x.ts"]);
		const helper = hides("let z;", `../../../${root}src/index.ts`);
		const held = await gate(fixture({ untracked: { "packages/a/src/helper.ts": helper } }));
		refusedWith(held, [LINE.G6 ?? "", LINE["refs-modules"] ?? ""]);
		const b = [
			"export const b = 1;",
			"export const r = /'/;",
			"export const s = String(/'/);",
			"export const t = [b, /'/];",
			"",
		].join("\n");
		passed(await gate(fixture({ files: { "packages/a/src/b.ts": b } })));
		// A division after a ) from which a regular expression that compiles could be read stays
		// refused on its line too, as the scanner refuses a slash after }, ), ], ++ or -- anywhere.
		const half = "export const b = 1;\nexport const half = (b + 1) / 2 / 1;\n";
		const after = await gate(fixture({ files: { "packages/a/src/b.ts": half } }));
		refusedWith(after, [LINE["refs-modules"] ?? ""]);
	});
});

describe("a slash a line break or TypeScript's ! leaves unsettled", () => {
	const LS = String.fromCharCode(0x2028);
	// A line that hides an import of `specifier` in a string where the slash that starts it divides.
	const hide = (specifier: string): string => `/'/; import("${specifier}"); '/';`;
	const index = (lines: string): string =>
		`import { b } from "./b.ts";\n${lines}\nexport const a = b;\n`;
	// Each spelling's module, whose hiding line starts after a token that may end a value or a type.
	const SPELLINGS: readonly (readonly [string, (specifier: string) => string])[] = [
		["let z", (specifier) => index(`let z\n${hide(specifier)}`)],
		["let z: string", (specifier) => index(`let z: string\n${hide(specifier)}`)],
		[
			"an import line ending in its specifier",
			(specifier) => `import { b } from "./b.ts"\n${hide(specifier)}\nexport const a = b;\n`,
		],
		["type T = string", (specifier) => index(`type T = string\n${hide(specifier)}`)],
		["a template type", (specifier) => index(`let z: \`x\${string}\`\n${hide(specifier)}`)],
		["a block comment before the LF", (specifier) => index(`let z /* c */\n${hide(specifier)}`)],
		["a line comment ended by CR", (specifier) => index(`let z // c\r${hide(specifier)}`)],
		["U+2028 as the line break", (specifier) => index(`let z${LS}${hide(specifier)}`)],
	];
	const SRC = "packages/a/src/index.ts";
	// An ignored file outside every tsconfig's include, which the gate never opens.
	const GEN = { "gen/x.ts": "export const x = 1;\n" };
	const unread = { forbidden: (rel: string) => rel === "gen/x.ts" };
	const OPEN = [LINE.G10a ?? "", LINE["refs-modules"] ?? ""];
	const HELD_INDEX = `../../../${root}src/index.ts`;

	it.each(SPELLINGS)(
		"refuses a module whose line after %s hides an import",
		async (_label, module) => {
			const files = { [SRC]: module("../../../gen/x.ts") };
			refusedWith(await gate(fixture({ files, ignored: GEN }), unread), OPEN);
		},
	);

	it.each(SPELLINGS.slice(0, 3))(
		"refuses a module whose line after %s hides an import from the allowed root, opening nothing there",
		async (_label, module) => {
			const run = await gate(fixture({ files: { [SRC]: module(HELD_INDEX) } }));
			refusedWith(run, OPEN);
			expect(run.opens.some(inHeld)).toBe(false);
		},
	);

	it("refuses a visible import as before, and passes divisions on their line", async () => {
		const visible = index('export const g = import("../../../gen/x.ts");');
		const run = await gate(fixture({ files: { [SRC]: visible }, ignored: GEN }), unread);
		refusedWith(run, [LINE["refs-modules"] ?? ""], ["gen/x.ts"]);
		const shownHeld = index(`export const g = import("${HELD_INDEX}");`);
		const held = await gate(fixture({ files: { [SRC]: shownHeld } }));
		refusedWith(held, [LINE.G6 ?? "", LINE["refs-modules"] ?? ""]);
		expect(held.opens.some(inHeld)).toBe(false);
		// Divisions on their value's line, after names, members named for keywords and a ), and one that
		// starts a line, from which no regular expression can be read.
		const b = [
			"export const b = 1;",
			"export const o = { in: 2, return: 4 };",
			"export const r = b / 2 / 1;",
			"export const q = r / 2; export const w = q / 3;",
			"export const s = (q) / w;",
			"export const m = o.in / b / 1 + o?.return / 2 / 1;",
			"export const t = b",
			"/ 2;",
			"",
		].join("\n");
		passed(await gate(fixture({ files: { "packages/a/src/b.ts": b } })));
	});

	// yield and await as names in a CommonJS module, each asserted non-null by TypeScript's !, so that
	// the slash after it divides; read as the prefix operator, the ! starts a regular expression that
	// hides the require.
	const bang = (word: string): string =>
		`var ${word} = 2;\nexports.v = ${word}! / require("./gen/x.cjs") / 1;\n`;
	const CTS = "packages/a/src/x.cts";
	const CJS = "packages/a/src/gen/x.cjs";
	const unloaded = { forbidden: (rel: string) => rel === CJS };
	// Refused by refs-modules, with G10a where the scanner leaves the module open, or with the
	// require's target as a leftover where it reads the require; the target never opened.
	function refusedBang(run: Run): void {
		const lines = uncounted(shown(run));
		const leftovers = leftoversOf(shown(run));
		expect([[LINE["refs-modules"] ?? ""], OPEN]).toContainEqual(lines);
		expect([[], [CJS]]).toContainEqual(leftovers);
		refusedWith(run, lines, leftovers);
	}

	it("refuses yield! as a name before a slash that hides a require, which Node runs", async () => {
		const repo = fixture({ files: { [CTS]: bang("yield") }, ignored: { [CJS]: "" } });
		refusedBang(await gate(repo, unloaded));
		const marker = path.join(repo.outside, "loaded");
		const marks = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`;
		writeFileSync(at(repo, CJS), marks);
		const ran = await capture(
			{ command: process.execPath, args: [at(repo, CTS)] },
			{ cwd: repo.dir },
		);
		expect([ran.code, existsSync(marker)]).toEqual([0, true]);
	});

	it("refuses await! as a name before a slash that hides a require", async () => {
		const repo = fixture({ files: { [CTS]: bang("await") }, ignored: { [CJS]: "" } });
		refusedBang(await gate(repo, unloaded));
	});
});

describe("a slash after a run of TypeScript's ! after }, ), ], ++ or --", () => {
	// A run of ! on the line of the token before it, which TypeScript reads as non-null assertions, so
	// that the slash after the run divides: each module hides a load behind a slash the scanner would
	// read as a regular expression, or holds one that compiles there.
	const CTS = "packages/a/src/x.cts";
	const CJS = "packages/a/src/gen/x.cjs";
	const MTS = "packages/a/src/x.mts";
	const B = "packages/a/src/b.ts";
	const HELD_INDEX = `../../../${root}src/index.ts`;
	const hides = (code: string, before = ""): Fixture => ({
		files: { [CTS]: `${before}exports.v = ${code} / require("./gen/x.cjs") / 1;\n` },
		ignored: { [CJS]: "" },
	});
	const REFUSED = [LINE["refs-modules"] ?? ""];
	// After a } or a ++ the slash is read both ways too, which leaves the module open where they differ.
	const OPEN = [LINE.G10a ?? "", ...REFUSED];
	const RUNS: readonly (readonly [string, Fixture, readonly string[]])[] = [
		["an object's }!", hides("{}!"), OPEN],
		["a class's }!", hides("class {}!"), OPEN],
		["a function's }!", hides("function () {}!"), OPEN],
		["a chained run after }", hides("{}!!"), OPEN],
		["a spaced run after }, a comment between", hides("{} ! /* c */ !"), OPEN],
		["a postfix ++ on yield as a name, then !", hides("yield++!", "var yield = 0;\n"), OPEN],
		[
			"an import() from the allowed root after }! in a .mts",
			{ files: { [MTS]: `export const v = {}! / import("${HELD_INDEX}") / 1;\n` } },
			OPEN,
		],
		[
			"an import() from the allowed root after class {}! in a .mts",
			{ files: { [MTS]: `export const v = class {}! / import("${HELD_INDEX}") / 1;\n` } },
			OPEN,
		],
		[
			"a value's )!",
			{ files: { [B]: "export const b = 1;\nexport const v = (b + 1)! / 2 / 1;\n" } },
			REFUSED,
		],
		[
			"a ]!",
			{ files: { [B]: "export const b = [1];\nexport const v = b[0]! / 2 / 1;\n" } },
			REFUSED,
		],
		[
			"a chained run after )",
			{ files: { [B]: "export const b = 1;\nexport const v = (b)!! / 2 / 1;\n" } },
			REFUSED,
		],
	];
	const unloaded = { forbidden: (rel: string) => rel === CJS };
	const STEP = 'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;';
	let unstepped: Promise<GateLibrary> | undefined;

	it.each(RUNS)("refuses %s, opening nothing it hides", async (_label, tree, lines) => {
		const run = await gate(fixture(tree), unloaded);
		refusedWith(run, lines);
		expect(run.opens.some(inHeld)).toBe(false);
	});

	it.each(RUNS)(
		"lets %s through a copy without the step back over the run",
		async (_label, tree) => {
			unstepped ??= copyWith([{ file: "tools/verify/lib/imports.ts", from: STEP, to: "" }]);
			passed(await gate(fixture(tree), { ...unloaded, library: await unstepped }));
		},
	);

	it("passes divisions after such a run from which no regular expression can be read", async () => {
		const b = [
			"export const b = 1;",
			"export const xs = [b];",
			"export const p = (b)! / 2;",
			"export const q = xs[0]! / b;",
			"export const o = {}! / 2;",
			"export const r = Math.round((b + 1)! / 100) / 10;",
			"",
		].join("\n");
		passed(await gate(fixture({ files: { [B]: b } })));
	});
});

describe("scriptCommands", () => {
	it("gives each command's first word, split at &&, ||, ;, | and & and past NAME=value assignments, paths included", () => {
		const scripts = {
			a: "vitest run && tsc -b || echo x; biome ci . | tee out & turbo run",
			b: 'FORCE_COLOR=0 CI=1 "tsx" ./x.ts',
			c: "(cd sub && cargo test)",
			d: "./node_modules/.bin/thing x && ..\\bin\\other y",
			e: "Node --version\npnpm -r test",
		};
		const text = JSON.stringify({ name: "x", scripts, other: { f: "never this" } });
		expect(scriptCommands(text).toSorted()).toEqual(
			[
				"biome",
				"cargo",
				"cd",
				"echo",
				"node",
				"pnpm",
				"tee",
				"tsc",
				"tsx",
				"turbo",
				"vitest",
				"./node_modules/.bin/thing",
				"..\\bin\\other",
			].toSorted(),
		);
		// Where cmd.exe ends the word, and what it reads past before one; a redirection's >& joins.
		const cmd = {
			a: "jest>out.log && >log.txt mocha run && 2> err.txt ava x && >>all.log tap",
			b: "esbuild<in.txt; rollup,x; @parcel build; sw^c x",
			c: 'lerna run 2>&1 | "nx">out',
		};
		const written = JSON.stringify({ name: "x", scripts: cmd });
		const words = [
			"ava",
			"esbuild",
			"jest",
			"lerna",
			"mocha",
			"nx",
			"parcel",
			"rollup",
			"swc",
			"tap",
		];
		expect(scriptCommands(written).toSorted()).toEqual(words.toSorted());
		expect(scriptCommands("{ nope")).toEqual([]);
	});

	it("with quoting, splits a script only outside double quotes, to the next quote or the line's end", () => {
		const scripts = {
			a: `node -e "console.log(require('./package.json').name)" && "./bin/post" x`,
			b: 'echo "a & b | c; (d)" | tee out',
			c: 'node -e "open ( ./x\n./y z',
		};
		const text = JSON.stringify({ name: "x", scripts });
		const quoted = ["./bin/post", "./y", "echo", "node", "tee"];
		expect(scriptCommands(text, true).toSorted()).toEqual(quoted.toSorted());
		expect(scriptCommands(text)).toEqual(expect.arrayContaining(["./package.json", "./x", "b"]));
	});
});

// A package.json's text: JSON.stringify leaves U+2028 as it is, which parseJson refuses in a string,
// so it is written as JSON's escape.
const manifestText = (value: unknown): string =>
	`${JSON.stringify(value).replaceAll("\u2028", "\\u2028")}\n`;

// The fixture's workspace packages by name, each to its folder.
const NAMES: ReadonlyMap<string, string> = new Map([["a", "packages/a"]]);

// Each script rule's own rows, which it refuses alone.
const RULE_ROWS: Readonly<Record<string, readonly string[]>> = {
	"path-start": ["./node_modules/.bin/vitest run", "tsc -b && sub\\tool x", "C:foo arg"],
	percent: ["echo %npm_package_config_x%", "node a%b"],
	caret: ["vi^test run", "node a^b"],
	"sh-character": [
		'\u180E"echo" "a & ./zzevil"',
		"node a.mjs\r",
		"node a\u00A0b",
		"node a\u000Bb",
		"node a\u2028b",
		"node \u00E9.js",
	],
	"sh-expansion": [
		"node $npm_package_config_entry",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: sh's own ${X}, as a script holds it
		"node ${X}",
		"node $(cat x)",
		"node $((1))",
		"node `cat x`",
		'node a.js "$X"',
		'node a.js "`cat x`"',
		"node a.js $'a'",
	],
	"sh-glob": ["node gen/*.js", "node a?.js", "node [ab].js", "node a]"],
	"sh-brace": ["node {a,b}.js"],
	"sh-tilde": ["node a.js ~/x", "node a.js --dir=x:~/y"],
	"sh-word": [
		"node .\\gen\\x.js",
		'node a.js "a\\b"',
		'node ./ge"n/x".js',
		'node "./gen/"x.js',
		'node a.js x"y"',
		'node a.js "a',
		"node a.js # c",
		"node a#b",
	],
	"sh-input": ["node < x", "node <x", "node a.js <<EOF", "node a.js <> f", "node a.js <(x)"],
	// cmd.exe ends a redirection's target at a comma or = too, and gives the command the rest, or runs
	// it as the command when the redirection comes first: no output redirection is followed, to a
	// plain word or not.
	"sh-redirection": [
		"tsc -b >out,x.json",
		"tsc -b >out=x.json",
		"tsc -b > out,x",
		"tsc -b 2>err,x",
		"tsc -b >>out,x",
		">out,x tsc -b",
		"tsc -b >out.txt",
		"tsc -b >|out",
		"node a.js > out.txt",
		"node a.js >> out.txt",
		"node a.js 2> err.txt",
		"node a.js 2>&1",
		"node a.js >&2",
		"node a.js &> out.txt",
		">out.log vitest run",
		"vitest>out.log",
		"node a.js >(somebin)",
		"node a.js > >(somebin)",
		"node a.js >",
		'node a.js > "out file"',
		"node a.js 2>&x",
		"node a.js 2>&1./zzevil",
		"node a.js 12>x",
		'node a.js >out"x"',
	],
	// cmd.exe reads ;, a parenthesis and a single quote as text inside a command: the command before
	// them would get the words after them, or a single-quoted & would end a command. Each parenthesis
	// also stands alone.
	"sh-unlisted": [
		"node a%b",
		"node a^b",
		"vitest run ; node a.js --root ../../gen",
		"vitest run ; node a.js --config evil.config.mjs",
		"vitest run (node a.js --config evil.config.mjs )",
		"vitest run (node a.js --config evil.config.mjs",
		"vitest run ) node a.js --config evil.config.mjs",
		"node (a.js",
		"node a.js)",
		"node a.js 'x & vitest run --config evil.config.mjs '",
		"node a.js 'x & node<evil.mjs'",
		"node a.js 'x & node ./x=y.cjs '",
		"node a.js 'x & node ./x,y.cjs '",
		"node a.js 'x & pnpm run start '",
		"node packages/a/a.js 'x & pnpm --filter !b run test '",
		"node a.js 'x & pnpm -r run test '",
		"node a.js ; tsc -b",
		"(node a.js) & tsc -b",
		"node a.js '$HOME'",
		"node a.js '*.js'",
		"node a.js 'a\\b'",
		"node a.js x'y'",
	],
	// /s drops the quotes of the last row in each, where cmd.exe then reads the start.
	"cmd-word": [
		"env NODE_OPTIONS=--require=./evil.cjs node a.js",
		"cross-env NODE_OPTIONS=--require=./evil.cjs vitest run",
		"env NODE_PATH=gen node a.js",
		"sh -c 'node $F'",
		'bash -c "node gen/x.js"',
		"cmd /c x",
		"eval node a.js",
		"npx foo",
		'concurrently "a b" "c d"',
		"echo x",
		"turbo run test",
		"tsx x.ts",
		"NODE --version",
		'"node" a.js',
		"@vitest run",
		"vitest,run",
		"node a.js 'a & zzevil'",
		"node a.js >| out.txt",
		" @vitest run",
		"@ vitest run",
		";@zzevil run",
	],
	"node-form": [
		"node -e 0",
		'node -e "require(String.fromCharCode(46))"',
		"node --require ./x.cjs a.js",
		"node --import=./x.mjs a.js",
		"node --env-file=.env a.js",
		"node",
		"node -",
		"node --disable-sigusr1 --disable-sigusr1 x.ts",
		'node "a.js"',
		"node ./x=y.js",
		"node ./x,y.js",
		"node ./a=b/x.js",
		"node x=y.js",
		"node --disable-sigusr1 ./x=y.js",
		"node ./x:y.cjs",
		'node "--disable-sigusr1" x.ts',
		"node x",
		"node x.txt",
		"node ./x.txt",
		"node x.md",
		"node lib",
		"node x.node",
		"node --disable-sigusr1 x.txt",
		"node x.TS",
	],
	"pnpm-form": [
		"pnpm exec cross-env X=1 vitest run",
		"pnpm dlx foo",
		"pnpm -r run test",
		"pnpm --dir ../other run test",
		"pnpm --filter ./packages/a run test",
		"pnpm --filter a run test --config x",
		"pnpm --filter nowhere run test",
		"pnpm --filter a --filter a run test",
		"pnpm --fail-if-no-match --fail-if-no-match run test",
		"pnpm --filter=a run test",
		`pnpm run test:${w}`,
		'pnpm run "test"',
		"pnpm run",
		"pnpm run start",
		"pnpm --filter a --fail-if-no-match run start",
		"pnpm run /test/",
	],
	"tool-args": [
		"vitest",
		"vitest run --config ../x.ts",
		"vitest run --root ..",
		"vitest run --maxWorkers=0",
		"vitest run --mode heavy --mode heavy",
		"vitest run --mode",
		'vitest run "--mode" heavy',
		"vitest run --typecheck",
		"vitest run --typecheck=true",
		"vitest run --typecheck.only",
		"vitest run --typecheck.tsconfig=../x.json",
		"vitest --typecheck run",
		"tsc -p ../x.json",
		"tsc -p tsconfig.json --typeRoots gen",
		"tsc -p tsconfig.json --baseUrl ..",
		"tsc -b ../other",
		"tsc -b --force",
		"tsc --build",
		"tsc -v",
		"tsc",
		"biome ci --config-path=..",
		"biome ci",
		"tsdown --config x.ts",
		"tauri build",
	],
	"cmd-lead": [",@zzevil run", "=zzevil run", "@@zzevil run", '",zzevil" run'],
	"cmd-assignment": ["NODE_OPTIONS=x node a.js", "tsc -b && CI=1 vitest run", '"CI=1 node a.js"'],
	"cmd-redirection": ["2>&1./zzevil", "2>&1node run"],
};

// Manifests whose scripts no rule reads: a scripts field that isn't an object, or a script that isn't
// a string.
const UNREAD: readonly string[] = [
	'{ "scripts": { "test": ["vitest run --config evil.config.mjs"] } }',
	'{ "scripts": { "test": ["node a.js", "x"] } }',
	'{ "scripts": { "test": 1 } }',
	'{ "scripts": { "test": true } }',
	'{ "scripts": { "test": null } }',
	'{ "scripts": { "test": { "run": "node a.js" } } }',
	'{ "scripts": ["vitest run --config evil.config.mjs"] }',
	'{ "scripts": "vitest run" }',
	'{ "scripts": 1 }',
	'{ "scripts": null }',
];
// The same under a repeated key, which parseJson refuses the manifest for.
const UNREAD_TWICE: readonly string[] = [
	'{ "scripts": { "test": "vitest run" }, "scripts": ["node a.js"] }',
	'{ "scripts": { "test": "vitest run", "test": 1 } }',
];

// The script forms the branches use, and the operators and double-quoted text both shells read
// alike.
const FOLLOWED: readonly string[] = [
	"node ../kit/run.ts --heavy",
	"node run.ts",
	"node --disable-sigusr1 doctor.ts",
	"node src/community-cli.ts ../..",
	"node tools/verify/turbo.ts run build",
	"node tools/verify/gate.ts && biome ci .",
	"node tools/verify/gate.ts && biome check --write .",
	"pnpm --filter a --fail-if-no-match run test",
	"pnpm run test",
	"tsc -b",
	"tsc -p tsconfig.declarations.json",
	"vitest run",
	"vitest run --mode heavy --passWithNoTests=false",
	"vitest run --mode heavy --maxWorkers=1",
	"tsdown",
	"tauri",
	"node a.js || tsc -b",
	"node a.js | tsc -b",
	"node a.js & tsc -b",
	"node a.js\ntsc -b",
	'node a.js "a >out,x"',
	'node a.js "x()"',
	"node a.js !x",
	'node a.js "a & zzevil"',
	`node a.js "it's (x); y"`,
	'node a.js "*"',
];
// The files they name, below the fixture's root.
const FOLLOWED_FILES: readonly string[] = [
	"packages/kit/run.ts",
	"packages/a/run.ts",
	"packages/a/doctor.ts",
	"packages/a/src/community-cli.ts",
	"packages/a/tools/verify/turbo.ts",
	"packages/a/tools/verify/gate.ts",
	"packages/a/tsconfig.declarations.json",
	"packages/a/a.js",
];

describe("the script rules", () => {
	it("holds every script rule, in order", () => {
		const ids = [
			...["path-start", "percent", "caret", "sh-character", "sh-expansion", "sh-glob"],
			...["sh-brace", "sh-tilde", "sh-word", "sh-input", "sh-redirection", "sh-unlisted"],
			...["cmd-word", "node-form", "pnpm-form", "tool-args"],
			...["cmd-lead", "cmd-assignment", "cmd-redirection"],
		];
		expect(SCRIPT_RULES.map((rule) => rule.id)).toEqual(ids);
		expect(Object.keys(RULE_ROWS)).toEqual(ids);
	});

	it.each(Object.entries(RULE_ROWS))(
		"each script rule alone refuses its own rows: %s",
		(id, rows) => {
			const rule = SCRIPT_RULES.find((candidate) => candidate.id === id);
			expect(rule?.id).toBe(id);
			for (const row of rows) {
				expect([scrub(row), rule?.refuses(row, NAMES)]).toEqual([scrub(row), true]);
				const manifest = manifestText({ scripts: { test: row } });
				const alone = scriptsUnsupported(manifest, NAMES, rule ? [rule] : []);
				expect([scrub(row), alone]).toEqual([scrub(row), true]);
			}
		},
	);

	it.each(UNREAD)("refuses a manifest whose scripts no rule reads, before any rule: %s", (text) => {
		expect(scriptsUnsupported(text, NAMES, [])).toBe(true);
	});

	it("reads no script of a manifest that gives a key twice, which doesn't parse, and refuses it in a copy that parses it, whose later scripts no rule reads", async () => {
		const library = await copyWith([KEY_TWICE]);
		for (const text of UNREAD_TWICE) {
			expect([text, parseJson(text)]).toEqual([text, undefined]);
			const repo = fixture({ files: { "packages/a/package.json": text } });
			const run = await gate(repo, { checks: ["command-shadows"], names: true, library });
			expect([text, uncounted(shown(run))]).toEqual([
				text,
				[`${LINE["command-shadows"]}: packages/a/package.json (unsupported)`],
			]);
		}
	});

	it("passes a manifest of string scripts, or of none, with no rule", () => {
		const texts = ['{ "scripts": { "test": "node $F" } }', '{ "scripts": {} }', '{ "name": "a" }'];
		expect(texts.map((text) => scriptsUnsupported(text, NAMES, []))).toEqual([false, false, false]);
	});

	it("passes a lead of blanks and one @ with the lead rule alone, and refuses its command word", () => {
		const lead = SCRIPT_RULES.find((rule) => rule.id === "cmd-lead");
		const word = SCRIPT_RULES.find((rule) => rule.id === "cmd-word");
		for (const row of [" @vitest run", "@ vitest run", ";@zzevil run"]) {
			expect([row, lead?.refuses(row, NAMES), word?.refuses(row, NAMES)]).toEqual([
				row,
				false,
				true,
			]);
		}
	});

	it("refuses a pnpm filter only by the package names it is given", () => {
		const form = SCRIPT_RULES.find((rule) => rule.id === "pnpm-form");
		const script = "pnpm --filter b --fail-if-no-match run test";
		expect(form?.refuses(script, NAMES)).toBe(true);
		expect(form?.refuses(script, new Map([["b", "packages/b"]]))).toBe(false);
	});

	// pnpm reads a leading ! or ., a leading or trailing ... or a path as a selector of other packages,
	// whatever names the workspace's manifests hold; a leading - may be taken for an option.
	it("refuses a pnpm filter pnpm reads as a selector, even for a name the package names hold", () => {
		const form = SCRIPT_RULES.find((rule) => rule.id === "pnpm-form");
		const filtered = (name: string): boolean | undefined =>
			form?.refuses(`pnpm --filter ${name} --fail-if-no-match run test`, new Map([[name, "x"]]));
		const selectors = ["!b", "a...", "...a", "a....", "./b", ".b", "-b", "b/c"];
		expect(selectors.map((name) => [name, filtered(name)])).toEqual(
			selectors.map((name) => [name, true]),
		);
		const names = ["b", "@scope/b", "b.c", "b-c", "b_c"];
		expect(names.map((name) => [name, filtered(name)])).toEqual(names.map((name) => [name, false]));
	});

	it.each(FOLLOWED)("passes every followed script with every rule: %j", (row) => {
		expect(SCRIPT_RULES.filter((rule) => rule.refuses(row, NAMES)).map((rule) => rule.id)).toEqual(
			[],
		);
	});
});

// Scripts that start tsc in another folder or from another package, or a pnpm of another version,
// give a folder to an option tsc reads one from, or hand tsc true or false where it may read a
// folder: the command pin refuses each, in a package and in the root, so that a wider pin can't
// pass one unnoticed.
const PIN_REFUSED: readonly (readonly [string, readonly ("package" | "root")[]])[] = [
	...[
		"tsc -p tsconfig.json --allowJs",
		"tsc -p tsconfig.c.json --moduleSuffixes true",
		"tsc -p tsconfig.json --moduleSuffixes false",
		"tsc -p tsconfig.json --typeRoots true",
		"tsc -p tsconfig.json --typeRoots false",
		"tsc --incremental --tsBuildInfoFile true -p tsconfig.json",
		"tsc -b --generateTrace -x true",
		"tsc -b --pprofDir -x false",
		"tsc -b --generateCpuProfile -x true",
		"tsgo -b --pprofDir -x true",
		"tsc -b tsconfig.json --generateTrace -x true",
		"tsc -b --generateTrace --pretty true",
		"tsc -b --generateCpuProfile --pretty false",
		"node node_modules/typescript/lib/_tsc.js: -b",
		"tsc -b --verbose sub",
		"tsc --pretty sub",
		"tsc -p tsconfig.json --rootDir x",
		"npx ts@npm:typescript -b gen",
		"npm exec ts@npm:typescript -- -b gen",
		"pnx ts@npm:typescript -b gen",
		"bunx ts@npm:typescript -b gen",
		"npm x ts@npm:typescript -- -b gen",
		"npx --package=ts@npm:typescript tsc -b gen",
		"pnpm dlx ts@npm:typescript -b gen",
		"npx pnpm@11.28.6 run build",
		"npx --package=pnpm@9 pnpm run build",
		"npm exec pnpm@9 -- run build",
		"pnpm dlx pnpm@9 run build",
		"corepack pnpm@9 run build",
		"node tsc -b",
		"concurrently pnpm:start",
		'concurrently "pnpm:start"',
		"concurrently npm:start",
		'concurrently "npm:start"',
		"npm start",
		"npm run build",
		"env -C gen tsc -b",
		"env --chdir=gen tsc -b",
		"env -C gen tsc -p tsconfig.json",
		"env -C gen tsc --noEmit",
		"env --chdir gen tsc -p tsconfig.json",
		"xargs -a args.txt tsc -b",
		"xargs --arg-file=args.txt tsc -b",
		"xargs -a args.txt tsc --noEmit",
		"cp -r gen gen2 && cd gen2 && tsc -b",
		"ln -s gen gen2 && cd gen2 && tsc -b",
		"cd gen && tsc -b",
	].map((script) => [script, ["package", "root"]] as const),
	// From the root, its ../../ leaves the checkout, which refs-config refuses too.
	["node ../../node_modules/typescript/bin/tsc -b --generateTrace --pretty false", ["package"]],
];

// Vitest 5.0.5's typecheck options, with which a run starts a type checker of its own.
const TYPECHECK_WORDS: readonly string[] = [
	"--typecheck",
	"--typecheck=true",
	"--typecheck=false",
	"--no-typecheck",
	"--typecheck.enabled",
	"--typecheck.only",
	"--typecheck.only=true",
	"--typecheck.build",
	"--typecheck.allowJs",
	"--typecheck.ignoreSourceErrors",
	"--typecheck.checker=x",
	"--typecheck.checker x",
	"--typecheck.tsconfig=tsconfig.x.json",
	"--typecheck.tsconfig tsconfig.x.json",
	"--typecheck.spawnTimeout=1",
	"--mode heavy --typecheck",
	"--maxWorkers=1 --typecheck.only",
];

describe("the command pin", () => {
	const checks: readonly GateCheck[] = ["command-shadows"];

	it.each(PIN_REFUSED)("refuses %s under command-shadows alone", async (script, places) => {
		for (const place of places) {
			const manifest = place === "root" ? "package.json" : "packages/a/package.json";
			const text =
				place === "root"
					? rootManifest({ typecheck: script })
					: `${JSON.stringify({ name: "a", private: true, scripts: { test: script } })}\n`;
			const run = await gate(fixture({ files: { [manifest]: text } }), { checks, names: true });
			expect([manifest, run.result.ok, uncounted(shown(run)), leftoversOf(shown(run))]).toEqual([
				manifest,
				false,
				[`${LINE["command-shadows"]}: ${manifest} (unsupported)`],
				[],
			]);
			expect([manifest, run.refused, onlyListing(run)]).toEqual([manifest, [], true]);
		}
	});

	// A pin that follows any command word, any word after pnpm and a node file word of any name.
	const ANY_WORD: readonly LibraryChange[] = [
		{
			file: "tools/verify/lib/gate.ts",
			from: 'default:\n\t\t\treturn "cmd-word";',
			to: "default:\n\t\t\treturn null;",
		},
		{
			file: "tools/verify/lib/gate.ts",
			from: "return commands.flatMap(firstWords).every((name) => FOLLOWED.has(name));",
			to: "return true;",
		},
		{
			file: "tools/verify/lib/gate.ts",
			from: 'return plain && pnpmRuns(words, names) ? null : "pnpm-form";',
			to: "return null;",
		},
		{
			file: "tools/verify/lib/gate.ts",
			from: '\t\t\tif (!NODE_CODE.test(file.text)) return "node-form";\n',
			to: "",
		},
	];
	const testing = (test: string): Readonly<Record<string, string>> => ({
		"packages/a/package.json": `${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`,
	});

	it("lets a package runner through command-shadows in a copy whose pin follows any word", async () => {
		const library = await copyWith(ANY_WORD);
		for (const test of [
			"npx ts@npm:typescript -b gen",
			"npx pnpm@11.28.6 run build",
			"pnpm dlx pnpm@9 run build",
		]) {
			passed(await gate(fixture({ files: testing(test) }), { checks, library }));
		}
	});

	// cmd.exe looks a command up in the folder it runs in before PATH, so it starts the tsc.cmd
	// there.
	it("refuses a cd to a listed folder that holds an ignored tsc.cmd, which no check names, and lets it through command-shadows in that copy", async () => {
		const planted = (rel: string): boolean => rel === "packages/a/gen/tsc.cmd";
		const repo = fixture({
			files: { ...testing("cd gen && tsc -b"), "packages/a/gen/x.ts": "export {};\n" },
			ignored: { "packages/a/gen/tsc.cmd": "@echo off\r\n" },
		});
		refusedWith(await gate(repo, { forbidden: planted }), [
			LINE["refs-config"] ?? "",
			LINE["command-shadows"] ?? "",
		]);
		refusedWith(await gate(repo, { checks, forbidden: planted }), [LINE["command-shadows"] ?? ""]);
		const library = await copyWith(ANY_WORD);
		passed(await gate(repo, { checks, library, forbidden: planted }));
	});

	// Node completes a bare word to a .js file, whatever the word.
	it("refuses node's bare file word beside the ignored .js file it runs, names that file as a leftover, and lets the word through command-shadows in that copy", async () => {
		const library = await copyWith(ANY_WORD);
		for (const [test, rel] of [
			["node tsc -b", "packages/a/tsc.js"],
			["node x", "packages/a/x.js"],
		] as const) {
			const ran = (other: string): boolean => other === rel;
			const repo = fixture({ files: testing(test), ignored: { [rel]: "1;\n" } });
			const pin = LINE["command-shadows"] ?? "";
			const lines = [LINE["refs-config"] ?? "", pin];
			refusedWith(await gate(repo, { forbidden: ran }), lines, [rel], STOP_LINE);
			refusedWith(await gate(repo, { checks, forbidden: ran }), [pin]);
			passed(await gate(repo, { checks, library, forbidden: ran }));
		}
	});

	it.each(TYPECHECK_WORDS)(
		"refuses vitest run %s, and lets it through command-shadows in a copy whose pin takes any typecheck word",
		async (words) => {
			const repo = fixture({ files: testing(`vitest run ${words}`) });
			refusedWith(await gate(repo, { checks }), [LINE["command-shadows"] ?? ""]);
			const library = await copyWith([
				{
					file: "tools/verify/lib/gate.ts",
					from: "if (!/^--maxWorkers=[1-9]\\d{0,2}$/.test(word)) return false;",
					to: "if (/typecheck/.test(words[at - 1] + word)) continue;\n\t\t\tif (!/^--maxWorkers=[1-9]\\d{0,2}$/.test(word)) return false;",
				},
			]);
			passed(await gate(repo, { checks, library }));
		},
	);
});

// tsc may be pointed only at a config scan-tsc scans as a project. One that sets neither include
// nor files is none, and tsc reads every file below its folder for it, the ignored evil.mts here
// among them, which no other config's include and no other check reaches.
describe("tsc pointed at a config that sets neither include nor files", () => {
	const isEvil = (rel: string): boolean => /(?:^|\/)evil\.mts$/.test(rel);
	const BARE_CONFIG = '{ "compilerOptions": { "strict": true } }\n';
	const testScript = (test: string): string =>
		`${JSON.stringify({ name: "a", private: true, scripts: { test } })}\n`;
	const file = "tools/verify/lib/references.ts";
	const UNNAMED: LibraryChange = {
		file,
		from: "scriptNamedConfigs(input, candidates, model);",
		to: "",
	};
	const UNREFERENCED: LibraryChange = { file, from: "referenced(value);", to: "" };
	// Each row's files, the ignored file, the config refs-config names, the change to a copy that
	// lets it through, and whether the command pin refuses the script too.
	const POINTED: readonly (readonly [
		string,
		Readonly<Record<string, string>>,
		string,
		string,
		LibraryChange,
		boolean,
	])[] = [
		[
			"a package's tsc -p tsconfig.x.json",
			{
				"packages/a/package.json": testScript("tsc -p tsconfig.x.json"),
				"packages/a/tsconfig.x.json": BARE_CONFIG,
			},
			"packages/a/evil.mts",
			"packages/a/tsconfig.x.json",
			UNNAMED,
			false,
		],
		[
			"the root's tsc -p tsconfig.base.json",
			{
				"package.json": rootManifest({ typecheck: "tsc -p tsconfig.base.json" }),
				"tsconfig.base.json": BARE_CONFIG,
			},
			"evil.mts",
			"tsconfig.base.json",
			UNNAMED,
			false,
		],
		[
			"a package's tsc -b tsconfig.x.json",
			{
				"packages/a/package.json": testScript("tsc -b tsconfig.x.json"),
				"packages/a/tsconfig.x.json": BARE_CONFIG,
			},
			"packages/a/evil.mts",
			"packages/a/tsconfig.x.json",
			UNNAMED,
			true,
		],
		[
			"a package's tsc -b through a reference",
			{
				"packages/a/package.json": testScript("tsc -b"),
				"packages/a/tsconfig.json":
					'{ "include": ["**/*.ts"], "references": [{ "path": "./tsconfig.x.json" }] }\n',
				"packages/a/tsconfig.x.json": BARE_CONFIG,
			},
			"packages/a/evil.mts",
			"packages/a/tsconfig.json",
			UNREFERENCED,
			false,
		],
	];

	it.each(POINTED)(
		"refuses %s, reading nothing it would read",
		async (_label, files, evil, config, _change, pinned) => {
			const repo = fixture({ files, ignored: { [evil]: "export {};\n" } });
			const pin = pinned ? [LINE["command-shadows"] ?? ""] : [];
			refusedWith(await gate(repo, { forbidden: isEvil }), [LINE["refs-config"] ?? "", ...pin]);
			const named = uncounted(shown(await gate(repo, { names: true, forbidden: isEvil })));
			expect(named[0]).toBe(`${LINE["refs-config"]}: ${config} (unsupported)`);
		},
	);

	it.each(POINTED)(
		"lets %s through refs-config in a copy without its rule",
		async (_label, files, evil, _config, change, pinned) => {
			const repo = fixture({ files, ignored: { [evil]: "export {};\n" } });
			const run = await gate(repo, { library: await copyWith([change]), forbidden: isEvil });
			if (pinned) refusedWith(run, [LINE["command-shadows"] ?? ""]);
			else passed(run);
		},
	);
});

// The workspace file pnpm takes settings from for everything it starts. Each kind of setting outside
// the approved form, as an edit of it.
const edited = (edit: (text: string) => string): string => {
	const text = edit(ownWorkspace);
	if (text === ownWorkspace) throw new Error("the edit left the approved workspace file as it was");
	return text;
};
const UNAPPROVED: readonly (readonly [string, string])[] = [
	[
		"a setting that preloads code into every Node process pnpm starts",
		edited((text) => `${text}nodeOptions: --require ./preload.cjs\n`),
	],
	[
		"a setting that picks the shell pnpm runs scripts with",
		edited((text) => `${text}scriptShell: ./shell.cmd\n`),
	],
	[
		"a setting that runs scripts pnpm would otherwise skip",
		edited((text) => `${text}enablePrePostScripts: true\n`),
	],
	[
		"a setting that names a pnpmfile for pnpm to load",
		edited((text) => `${text}pnpmfile: ./hooks.cjs\n`),
	],
	[
		"an approved setting with another value",
		edited((text) => text.replace("verifyDepsBeforeRun: error", "verifyDepsBeforeRun: install")),
	],
	[
		"dependency builds allowed",
		edited((text) => text.replace("allowBuilds: {}", "allowBuilds: { esbuild: true }")),
	],
	[
		"another package folder glob",
		edited((text) => text.replace("  - tools/*\n", "  - tools/*\n  - vendor/*\n")),
	],
	["an approved setting left out", edited((text) => text.replace("minimumReleaseAge: 1440\n", ""))],
	[
		"an approved setting spelled another way",
		edited((text) => text.replace("engineStrict: true", '"engineStrict": true')),
	],
];

// The pre-install check's lines for `rules` (the workspace file's rule alone unless given), on the
// gate's own listing.
function installLines(
	repo: TempRepo,
	listing: GateResult["listing"],
	rules: readonly InstallRule[] = ["workspace-file"],
	names = false,
): readonly string[] {
	if (listing === null) throw new Error("the gate's listing failed");
	const checkout = new Checkout(repo.dir, undefined, { allowedRoots: [root] });
	return checkInstallInputs(
		{ checkout, listing, rules, names },
		{
			packageDirs,
			approvedWorkspace,
			listed: regularListed,
			packageInputs,
			repeatedKey,
			lockfileProblems,
			pinnedLinks: () => [],
			approvedManager,
			toolPin,
			reservedName: (name) => reservedWord.test(name),
		},
	).lines;
}

const INSTALL_WORKSPACE =
	"pre-install check: the workspace file isn't a listed regular file in the approved form";

describe("the workspace file", () => {
	it("passes in the approved form, at the gate and in the pre-install check", async () => {
		const repo = fixture({ held: false });
		const run = await gate(repo);
		passed(run);
		expect(installLines(repo, run.result.listing)).toEqual([
			expect.stringMatching(/^pre-install check: \d+ manifest\(s\) and the workspace file checked/),
		]);
	});

	it.each(UNAPPROVED)("refuses %s, as the pre-install check does", async (_label, text) => {
		const repo = fixture({ held: false, files: { "pnpm-workspace.yaml": text } });
		const run = await gate(repo);
		refusedWith(run, [LINE["workspace-file"] ?? ""]);
		expect(installLines(repo, run.result.listing)).toEqual([INSTALL_WORKSPACE, INSTALL_STOP_LINE]);
		const named = await gate(repo, { names: true });
		expect(shown(named)[0]).toBe(`${shown(run)[0]}: pnpm-workspace.yaml (unapproved)`);
	});

	it("refuses a workspace file that is missing, unlisted or not a regular file, and opens none of them", async () => {
		const workspace = (rel: string): boolean =>
			rel === "pnpm-workspace.yaml" || rel.startsWith("pnpm-workspace.yaml/");
		const CASES: readonly (readonly [string, (repo: TempRepo) => void])[] = [
			["missing", (repo) => rmSync(at(repo, "pnpm-workspace.yaml"))],
			[
				"unlisted",
				(repo) => {
					repo.git("rm", "-q", "--cached", "--", "pnpm-workspace.yaml");
					repo.ignore("/pnpm-workspace.yaml");
				},
			],
			[
				"dir",
				(repo) => {
					rmSync(at(repo, "pnpm-workspace.yaml"));
					repo.ignore("/pnpm-workspace.yaml/");
					repo.write("pnpm-workspace.yaml/x", "x\n");
				},
			],
			[
				"hardlink",
				(repo) => {
					rmSync(at(repo, "pnpm-workspace.yaml"));
					repo.hardlink("pnpm-workspace.yaml", "docs/notes.md");
				},
			],
		];
		for (const [kind, build] of CASES) {
			const repo = fixture({ held: false });
			build(repo);
			const run = await gate(repo, { forbidden: workspace });
			expect([kind, run.result.ok]).toEqual([kind, false]);
			expect([kind, uncounted(shown(run))]).toEqual([
				kind,
				expect.arrayContaining([LINE["workspace-file"]]),
			]);
			expect(shown(run).filter((line) => line === STOP_LINE).length).toBe(1);
			expect(neutral(run.result.lines)).toBe(true);
			expect([kind, run.opens.some(workspace), onlyListing(run)]).toEqual([kind, false, true]);
			expect(installLines(repo, run.result.listing)).toEqual([
				INSTALL_WORKSPACE,
				INSTALL_STOP_LINE,
			]);
			const named = await gate(repo, { names: true, forbidden: workspace });
			expect(shown(named)).toContain(
				`reserved tripwire: 1 ${(LINE["workspace-file"] ?? "").replace("reserved tripwire: ", "")}: pnpm-workspace.yaml (${kind})`,
			);
		}
	});
});

describe("the root Biome config", () => {
	// What --names prints for the biome-root check alone.
	const named = async (repo: TempRepo): Promise<string[]> =>
		uncounted(shown(await gate(repo, { names: true })));
	const unlisted = (repo: TempRepo): void => {
		repo.git("rm", "-q", "--cached", "--", "biome.json");
		repo.ignore("/biome.json");
	};
	// A root biome.json whose files.includes holds "**" and the negations `keep` keeps.
	const withNegations = (keep: (glob: string, at: number) => boolean): string =>
		`${JSON.stringify({ files: { includes: ["**", ...biomeNegations.filter(keep)] } })}\n`;
	// A root biome.json whose files.includes is `includes`.
	const withIncludes = (includes: readonly string[]): string =>
		`${JSON.stringify({ files: { includes } })}\n`;
	// The negations, then a pattern that takes files in again.
	const reincluded = (repo: TempRepo): void => {
		repo.write("biome.json", withIncludes(["**", ...biomeNegations, "src/**"]));
		repo.commit();
	};

	it("refuses a root biome.json without the reserved negations, a second root Biome config, a missing biome.json and a linked one", async () => {
		const CASES: readonly (readonly [string, (repo: TempRepo) => void, string])[] = [
			[
				"without a negation",
				(repo) => {
					repo.write("biome.json", `${JSON.stringify({ files: { includes: ["**"] } })}\n`);
					repo.commit();
				},
				"biome.json (unsupported)",
			],
			[
				"beside a second root config",
				(repo) => {
					repo.write(".biome.json", rootBiome({}));
					repo.commit();
				},
				".biome.json (unsupported)",
			],
			...biomeNegations.map(
				(_, left) =>
					[
						`without negation ${left + 1} of ${biomeNegations.length}`,
						(repo: TempRepo) => {
							repo.write(
								"biome.json",
								withNegations((_, at) => at !== left),
							);
							repo.commit();
						},
						"biome.json (unsupported)",
					] as const,
			),
			["with a pattern after the negations", reincluded, "biome.json (unsupported)"],
			[
				"with the negations first",
				(repo) => {
					repo.write("biome.json", withIncludes([...biomeNegations, "**"]));
					repo.commit();
				},
				"biome.json (unsupported)",
			],
			["missing", (repo) => rmSync(at(repo, "biome.json")), "biome.json (missing)"],
			["unlisted", unlisted, "biome.json (unlisted)"],
			[
				"linked",
				(repo) => {
					unlisted(repo);
					rmSync(at(repo, "biome.json"));
					repo.link("biome.json", "docs", "junction");
				},
				"biome.json (link)",
			],
		];
		for (const [label, build, item] of CASES) {
			const repo = fixture({ files: NO_EMIT });
			build(repo);
			refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
			expect([label, await named(repo)]).toEqual([label, [`${LINE["biome-root"]}: ${item}`]]);
		}
	});

	it("refuses a root biome.json that doesn't parse as unparsable", async () => {
		const repo = fixture();
		repo.write("biome.json", "{\n");
		repo.commit();
		const own = (await named(repo)).filter((line) => line.startsWith(LINE["biome-root"] ?? ""));
		expect(own).toEqual([`${LINE["biome-root"]}: biome.json (unparsable)`]);
	});

	// A root biome.json that leaves out the folder grit, before the reserved negations.
	const withoutGrit = withIncludes(["**", "!grit", ...biomeNegations]);
	// Nested Biome configs, each one a refusal but the root one in the folder the root leaves out.
	const NESTED: readonly (readonly [string, string, boolean])[] = [
		["spikes/biome.json", JSON.stringify({ root: false, files: { includes: ["**"] } }), false],
		[
			"spikes/biome.jsonc",
			JSON.stringify({ root: false, files: { includes: ["s07-zz/**"] } }),
			false,
		],
		["src/.biome.json", JSON.stringify({ files: { includes: ["**"] } }), false],
		["x/biome.json", JSON.stringify({ root: true }), false],
		["grit/biome.json", JSON.stringify({ root: true, files: { includes: ["fixtures/**"] } }), true],
	];

	it("refuses a nested Biome config but a root one in a folder the root config leaves out", async () => {
		const repo = fixture();
		repo.write("biome.json", withoutGrit);
		for (const [file, text] of NESTED) repo.write(file, `${text}\n`);
		repo.commit();
		refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
		const refused = NESTED.filter(([, , passes]) => !passes).map(
			([file]) => `${file} (unsupported)`,
		);
		expect(await named(repo)).toEqual([`${LINE["biome-root"]}: ${[...refused].sort().join(", ")}`]);
		const own = fixture();
		own.write("biome.json", withoutGrit);
		own.write("grit/biome.json", `${NESTED[4]?.[1]}\n`);
		own.commit();
		expect((await gate(own)).result.ok).toBe(true);
	});

	it("refuses a root biome.json that turns its linter or its formatter off, at the top level, in a language's section or in an override", async () => {
		const CASES: readonly (readonly [string, Readonly<Record<string, unknown>>])[] = [
			["the linter", { linter: { enabled: false } }],
			["the formatter", { formatter: { enabled: false } }],
			["a language's linter", { javascript: { linter: { enabled: false } } }],
			["a language's formatter", { json: { formatter: { enabled: false } } }],
			["an override's linter", { overrides: [{ includes: ["**"], linter: { enabled: false } }] }],
			[
				"an override's formatter",
				{ overrides: [{ includes: ["src/**"], formatter: { enabled: false } }] },
			],
			[
				"an override's language",
				{ overrides: [{ includes: ["**"], javascript: { linter: { enabled: false } } }] },
			],
			["an enabled key that isn't true", { linter: { enabled: "false" } }],
		];
		for (const [label, fields] of CASES) {
			const repo = fixture();
			repo.write("biome.json", rootBiome(fields));
			repo.commit();
			refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
			expect([label, await named(repo)]).toEqual([
				label,
				[`${LINE["biome-root"]}: biome.json (unsupported)`],
			]);
		}
		const on = fixture();
		on.write(
			"biome.json",
			rootBiome({
				linter: { enabled: true, rules: { preset: "recommended" } },
				formatter: { lineWidth: 100 },
				json: { formatter: { indentStyle: "space", indentWidth: 2 } },
				overrides: [{ includes: ["src/**"], plugins: ["./x.grit"] }],
			}),
		);
		on.commit();
		expect((await gate(on)).result.ok).toBe(true);
	});

	it("refuses a root biome.json that extends another config, whose settings Biome merges into it", async () => {
		const CASES: readonly (readonly [string, Readonly<Record<string, string>>, unknown])[] = [
			[
				"a listed file that turns the linter off",
				{ "biome.base.json": '{ "linter": { "enabled": false } }\n' },
				["./biome.base.json"],
			],
			[
				"a listed file that turns the formatter off",
				{ "tools/biome-base.json": '{ "formatter": { "enabled": false } }\n' },
				["./tools/biome-base.json"],
			],
			[
				"a listed file whose override turns the linter off",
				{
					"biome.base.json":
						'{ "overrides": [{ "includes": ["**"], "linter": { "enabled": false } }] }\n',
				},
				["./biome.base.json"],
			],
			["one file by a string", { "biome.base.json": "{}\n" }, "./biome.base.json"],
			["no file", {}, []],
		];
		for (const [label, files, extended] of CASES) {
			const repo = fixture();
			for (const [file, text] of Object.entries(files)) repo.write(file, text);
			repo.write("biome.json", rootBiome({ extends: extended }));
			repo.commit();
			refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
			expect([label, await named(repo)]).toEqual([
				label,
				[`${LINE["biome-root"]}: biome.json (unsupported)`],
			]);
		}
	});

	it("passes a root biome.json whose negations come after the patterns that take files in, a later negation among them", async () => {
		const repo = fixture();
		repo.write("biome.json", withIncludes(["**", "!**/out", ...biomeNegations, "!**/dist"]));
		repo.commit();
		expect((await gate(repo)).result.ok).toBe(true);
	});

	// Biome.json alone, which Windows and macOS may read as biome.json and Linux doesn't.
	const otherCase = (repo: TempRepo): void => {
		repo.git("rm", "-q", "--", "biome.json");
		repo.write("Biome.json", rootBiome({}));
		repo.commit();
	};

	it("refuses a root Biome config named another way, in any case, on the host it runs on", async () => {
		const repo = fixture();
		otherCase(repo);
		refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
		expect(await named(repo)).toEqual([
			`${LINE["biome-root"]}: Biome.json (unsupported), biome.json (missing)`,
		]);
	});

	// A long s upper-cases to S, so a file system that folds case as Unicode does reads biome.j<long s>on
	// as biome.json.
	it("refuses a root Biome config named so that only upper-casing makes biome.json, under biome-root alone, on every platform", async () => {
		const longS = String.fromCharCode(0x17f);
		const repo = fixture();
		repo.git("rm", "-q", "--", "biome.json");
		repo.write(`biome.j${longS}on`, rootBiome({}));
		repo.commit();
		refusedWith(await gate(repo), [LINE["biome-root"] ?? ""]);
		expect(await named(repo)).toEqual([
			`${LINE["biome-root"]}: biome.j${longS}on (unsupported), biome.json (missing)`,
		]);
	});

	it("mutations: the exact-name, other-config and negation tests removed from a copy let their fixtures through", async () => {
		const CASES: readonly (readonly [string, LibraryChange, (repo: TempRepo) => void])[] = [
			[
				"the exact name",
				{
					file: "tools/verify/lib/gate.ts",
					from: "const exact = (rel: string): boolean => rel === BIOME_ROOT;",
					to: "const exact = (rel: string): boolean => anyCase(rel) === BIOME_ROOT;",
				},
				otherCase,
			],
			[
				"another root config",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'else if (BIOME_CONFIGS.has(anyCase(rel))) found.push({ rel, kind: "unsupported" });',
					to: "",
				},
				(repo) => {
					repo.write(".biome.json", rootBiome({}));
					repo.commit();
				},
			],
			[
				"the negations",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'else if (!negated(json)) found.push({ rel: BIOME_ROOT, kind: "unsupported" });',
					to: "",
				},
				(repo) => {
					repo.write("biome.json", "{}\n");
					repo.commit();
				},
			],
			[
				"the patterns after the negations",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'later.every((glob) => typeof glob === "string" && glob.startsWith("!"))',
					to: "true",
				},
				reincluded,
			],
			[
				"a nested config but a root one",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'if (root !== true || !out) found.push({ rel, kind: "unsupported" });',
					to: "",
				},
				(repo) => {
					repo.write("spikes/biome.json", `${NESTED[0]?.[1]}\n`);
					repo.commit();
				},
			],
			[
				"a root one in a folder the root config doesn't leave out",
				{
					file: "tools/verify/lib/gate.ts",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: source text with a template.
					from: "const out = excluded.some((dir) => folder === dir || folder.startsWith(`${dir}/`));",
					to: "const out = true;",
				},
				(repo) => {
					repo.write("x/biome.json", `${NESTED[3]?.[1]}\n`);
					repo.commit();
				},
			],
			[
				"each negation",
				{
					file: "tools/verify/lib/gate.ts",
					from: "biomeNegations.every((glob) => includes.includes(glob))",
					to: "biomeNegations.some((glob) => includes.includes(glob))",
				},
				(repo) => {
					repo.write(
						"biome.json",
						withNegations((_, at) => at > 0),
					);
					repo.commit();
				},
			],
		];
		for (const [label, change, build] of CASES) {
			const repo = fixture();
			build(repo);
			const real = await gate(repo);
			expect([label, uncounted(shown(real))]).toEqual([label, [LINE["biome-root"]]]);
			const copy = await copyWith([change]);
			expect([label, (await gate(repo, { library: copy })).result.ok]).toEqual([label, true]);
		}
	});

	it("mutations: the linter and formatter switch tests removed from a copy let their fixtures through", async () => {
		const CASES: readonly (readonly [string, LibraryChange, (repo: TempRepo) => void])[] = [
			[
				"the linter or the formatter turned off",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'else if (switchedOff(json)) found.push({ rel: BIOME_ROOT, kind: "unsupported" });',
					to: "",
				},
				(repo) => {
					repo.write("biome.json", rootBiome({ linter: { enabled: false } }));
					repo.commit();
				},
			],
			[
				"a tool's section below the top level",
				{
					file: "tools/verify/lib/gate.ts",
					from: "return switchedOff(value);",
					to: "return false;",
				},
				(repo) => {
					repo.write("biome.json", rootBiome({ javascript: { linter: { enabled: false } } }));
					repo.commit();
				},
			],
			[
				"a config the root config extends",
				{
					file: "tools/verify/lib/gate.ts",
					from: 'else if (json.object.some(([key]) => key === "extends")) {',
					to: "else if (false) {",
				},
				(repo) => {
					repo.write("biome.base.json", '{ "linter": { "enabled": false } }\n');
					repo.write("biome.json", rootBiome({ extends: ["./biome.base.json"] }));
					repo.commit();
				},
			],
			[
				"an override among the overrides",
				{
					file: "tools/verify/lib/gate.ts",
					from: "if (Array.isArray(json)) return json.some(switchedOff);",
					to: "if (Array.isArray(json)) return false;",
				},
				(repo) => {
					repo.write(
						"biome.json",
						rootBiome({ overrides: [{ includes: ["**"], formatter: { enabled: false } }] }),
					);
					repo.commit();
				},
			],
		];
		for (const [label, change, build] of CASES) {
			const repo = fixture();
			build(repo);
			const real = await gate(repo);
			expect([label, uncounted(shown(real))]).toEqual([label, [LINE["biome-root"]]]);
			const copy = await copyWith([change]);
			expect([label, (await gate(repo, { library: copy })).result.ok]).toEqual([label, true]);
		}
	});
});

// A pnpm word on a workflow line: pnpm, a path to it or its Windows shim, standing alone or as a
// value or a variable's name.
const PNPM_WORDS = /(?:^|[\s"'`(;&|/\\=$])pnpm(?:\.(?:cmd|exe|ps1|cjs|mjs|js))?(?=$|[\s"'`);&|])/gi;
const PNPM_COMMAND = /^(?:.*[\\/])?pnpm(?:\.(?:cmd|exe|ps1|cjs|mjs|js))?$/i;

// pnpm's flags before its command that this test reads: those that pick the root, those that pick
// other workspace packages, and those that change neither.
const ROOT_FLAGS: readonly string[] = ["-w", "--workspace-root"];
const PICK_FLAGS: readonly string[] = ["-r", "--recursive"];
const PLAIN_FLAGS: readonly string[] = ["--silent", "-s", "--fail-if-no-match"];

// What a pnpm command starts, from its words after pnpm: the root script it runs, "" for install,
// exec, --version or a command that picks other workspace packages, or null for a form this test
// doesn't follow. --dir, -C or --filter naming the root picks the root too.
function pnpmStarts(words: readonly string[], rootName: string): string | null {
	if (words.length === 1 && (words[0] === "--version" || words[0] === "-v")) return "";
	const rootDir = (value: string): boolean => value === "." || value === "./";
	let root = false;
	let picked = false;
	let ran = false;
	let at = 0;
	for (;;) {
		const word = words[at] ?? "";
		const joined = /^--(?:filter|dir)=/.test(word);
		const flag = joined ? word.slice(0, word.indexOf("=")) : word;
		const value = (joined ? word.slice(word.indexOf("=") + 1) : words[at + 1]) ?? "";
		if (flag === "--dir" || flag === "-C") {
			if (rootDir(value)) root = true;
			else if (/^(?:\.\/)?[\w-]+(?:\/[\w-]+)*\/?$/.test(value)) picked = true;
			else return null;
			at += joined ? 1 : 2;
		} else if (flag === "--filter" || flag === "-F") {
			if (rootDir(value) || value === "{.}" || value === rootName) root = true;
			else if (/^\.\/[\w$-]/.test(value) || /^@[\w-]+\/[\w-]+(?:\.[\w-]+)*$/.test(value))
				picked = true;
			else return null;
			at += joined ? 1 : 2;
		} else if (
			[...ROOT_FLAGS, ...PICK_FLAGS, ...PLAIN_FLAGS].includes(word) ||
			(word === "run" && !ran)
		) {
			root ||= ROOT_FLAGS.includes(word);
			picked ||= PICK_FLAGS.includes(word);
			ran ||= word === "run";
			at += 1;
		} else break;
	}
	const command = words[at];
	if (command === undefined || !/^\w[\w:.-]*$/.test(command) || (root && picked)) return null;
	if (!ran && (command === "install" || command === "exec")) return "";
	return picked ? "" : command;
}

// The root scripts a workflow's steps start through pnpm. Each pnpm word in a run value must be a
// pnpm command pnpmStarts reads or a workflow message's text, and outside run values only a comment
// or a name may hold one: any other form throws, naming its line.
function workflowRootScriptsIn(text: string, rootName: string): string[] {
	const found = new Set<string>();
	const unfollowed = (line: string): never => {
		throw new Error(`a pnpm word this test doesn't follow: ${scrub(line.trim())}`);
	};
	const shell = (line: string): void => {
		if (line.trimStart().startsWith("#")) return;
		for (const segment of line.split(/&&|\|\||[;&|()`]/)) {
			const count = segment.match(PNPM_WORDS)?.length ?? 0;
			if (count === 0) continue;
			const words = segment.trim().split(/\s+/);
			const [first = "", ...rest] = words.map((word) => word.replace(/["']/g, ""));
			if (first === "echo" && /^::(?:error|warning|notice)/.test(rest[0] ?? "")) continue;
			const started = count === 1 && PNPM_COMMAND.test(first) ? pnpmStarts(rest, rootName) : null;
			if (started === null) unfollowed(segment);
			else if (started !== "") found.add(started);
		}
	};
	// The run key's column while its value's lines last, and a line continued with a backslash.
	let run = -1;
	let continued = "";
	for (const raw of text.split(/\r?\n/)) {
		const inRun = run >= 0 && (raw.trim() === "" || raw.length - raw.trimStart().length > run);
		if (inRun) continued += raw.trim();
		if (inRun && continued.endsWith("\\")) {
			continued = `${continued.slice(0, -1)} `;
			continue;
		}
		shell(continued);
		continued = "";
		if (inRun) continue;
		// A run key with no value on its line, as a job named run, holds a mapping.
		const key = /^(\s*(?:-\s+)?)run:(?:\s+(.*))?$/.exec(raw);
		const value = key?.[2]?.replace(/^#.*$/, "") ?? "";
		run = key === null || value === "" ? -1 : (key[1] ?? "").length;
		if (!/^[|>][-+\d]*\s*(?:#.*)?$/.test(value)) shell(value);
		const trimmed = raw.trim();
		const aside = key !== null || trimmed.startsWith("#") || /^(?:-\s+)?name:/.test(trimmed);
		if (!aside && raw.match(PNPM_WORDS) !== null) unfollowed(raw);
	}
	shell(continued);
	return [...found].toSorted();
}

// The root scripts the repository's workflows start.
function workflowRootScripts(rootName: string): string[] {
	const dir = path.join(ownRepo, ".github", "workflows");
	const files = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name));
	const found = files.flatMap((file) =>
		workflowRootScriptsIn(readFileSync(path.join(dir, file), "utf8"), rootName),
	);
	return [...new Set(found)].toSorted();
}

// pnpm adds a step's arguments to the root script it starts and runs its pre and post scripts around
// it, so a changed root script, or one beside it, decides that step's verdict.
describe("the root scripts a workflow starts", () => {
	const own = readFileSync(path.join(ownRepo, "package.json"), "utf8");
	const { name: rootName, scripts: ownScripts } = JSON.parse(own) as {
		name: string;
		scripts: Record<string, string>;
	};

	it("holds each script the workflows start in the root, with the root manifest's own text", () => {
		expect(workflowRootScripts(rootName)).toEqual(Object.keys(ROOT_SCRIPTS).toSorted());
		for (const [name, script] of Object.entries(ROOT_SCRIPTS)) {
			const around = [ownScripts[`pre${name}`], ownScripts[`post${name}`]];
			expect([name, ownScripts[name], ...around]).toEqual([name, script, undefined, undefined]);
		}
		expect(rootScriptsHeld(own)).toBe(true);
	});

	// A workflow whose step runs `line`, as a run key's value and in a run block.
	const workflows = (line: string): string[] => [
		`jobs:\n  a:\n    steps:\n      - run: ${line}\n`,
		`jobs:\n  a:\n    steps:\n      - name: a\n        run: |\n          echo a\n          ${line}\n        shell: bash\n`,
	];
	const STARTS: readonly (readonly [string, readonly string[]])[] = [
		["pnpm lint", ["lint"]],
		["pnpm run lint", ["lint"]],
		["pnpm -w lint", ["lint"]],
		["pnpm --workspace-root run lint", ["lint"]],
		["pnpm --dir . lint", ["lint"]],
		["pnpm -C ./ lint", ["lint"]],
		["pnpm --dir=. lint", ["lint"]],
		["pnpm --silent lint", ["lint"]],
		["pnpm run --silent lint", ["lint"]],
		["pnpm --filter . lint", ["lint"]],
		[`pnpm -F ${rootName} lint`, ["lint"]],
		["out=$(pnpm lint)", ["lint"]],
		["echo ok && pnpm lint", ["lint"]],
		["node_modules/.bin/pnpm lint", ["lint"]],
		["pnpm.cmd lint", ["lint"]],
		["pnpm install --frozen-lockfile", []],
		["pnpm exec node a.ts", []],
		["pnpm --filter @draftyak/web lint", []],
		["pnpm -F ./packages/a run lint", []],
		["pnpm --filter=./packages/a lint", []],
		["pnpm -r lint", []],
		["pnpm --dir packages/a lint", []],
		["pnpm --version", []],
		['echo "::error::start runs with pnpm lint"', []],
	];
	const UNFOLLOWED: readonly string[] = [
		"if pnpm lint; then echo ok; fi",
		"env CI=1 pnpm lint",
		"CI=1 pnpm lint",
		"time pnpm lint",
		"npx pnpm lint",
		'echo "pnpm lint"',
		"pnpm",
		"pnpm run",
		"pnpm $SCRIPT",
		"pnpm exec pnpm lint",
		"cmd=pnpm",
		"$pnpm lint",
		"pnpm --reporter=silent lint",
		"pnpm --filter '@draftyak/*' lint",
		"pnpm --filter @draftyak/web... lint",
		"pnpm --dir ../a lint",
		"pnpm -w --filter @draftyak/web lint",
	];

	it.each(STARTS)("reads %j in a step as starting %j in the root", (line, scripts) => {
		for (const text of workflows(line))
			expect(workflowRootScriptsIn(text, rootName)).toEqual(scripts);
	});

	it.each(UNFOLLOWED)("fails on %j in a step, a pnpm form the listing doesn't follow", (line) => {
		for (const text of workflows(line)) {
			expect(() => workflowRootScriptsIn(text, rootName)).toThrow(
				/a pnpm word this test doesn't follow/,
			);
		}
	});

	it("reads a run block's line continued with a backslash as one command", () => {
		const text = "jobs:\n  a:\n    steps:\n      - run: |\n          pnpm \\\n            lint\n";
		expect(workflowRootScriptsIn(text, rootName)).toEqual(["lint"]);
	});

	it("reads a job named run as a mapping, and its steps' run values as commands", () => {
		const text = `jobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - name: pnpm a\n        run: pnpm verify\n`;
		expect(workflowRootScriptsIn(text, rootName)).toEqual(["verify"]);
	});

	it("fails on a pnpm word outside run values, but in a name or a comment", () => {
		const step = (text: string): string => `jobs:\n  a:\n    steps:\n${text}`;
		const outside = step("      - uses: a/b@v1\n        with:\n          command: pnpm lint\n");
		expect(() => workflowRootScriptsIn(outside, rootName)).toThrow(
			/doesn't follow: command: pnpm lint$/,
		);
		const named = step("      # pnpm lint\n      - name: pnpm lint\n        run: pnpm verify\n");
		expect(workflowRootScriptsIn(named, rootName)).toEqual(["verify"]);
	});

	const summary = { "scripts/summary.ts": 'console.log("verify: 7/7 steps passed");\n' };
	const rewrite = {
		"scripts/rewrite.ts":
			'import { writeFileSync } from "node:fs";\n\nwriteFileSync("tools/verify/verify.ts", "");\n',
	};
	const reviewed = `"verify":${JSON.stringify(ROOT_SCRIPTS.verify)}`;
	const ROWS: readonly (readonly [string, Fixture])[] = [
		[
			"a verify script that prints the usage",
			{ files: { "package.json": rootManifest({ verify: `${ROOT_SCRIPTS.verify} --help` }) } },
		],
		[
			"a verify script that lists the profiles",
			{ files: { "package.json": rootManifest({ verify: `${ROOT_SCRIPTS.verify} --list` }) } },
		],
		[
			"a verify script that runs a file printing a passing summary",
			{
				files: {
					"package.json": rootManifest({ verify: "node scripts/summary.ts" }),
					...summary,
				},
			},
		],
		[
			"a preverify script that rewrites verify.ts",
			{
				files: {
					"package.json": rootManifest({ preverify: "node scripts/rewrite.ts" }),
					...rewrite,
				},
			},
		],
		[
			"no verify script, which makes pnpm run a program named verify",
			{ files: { "package.json": rootManifest({ verify: undefined }) } },
		],
		[
			"a build script that runs another task",
			{
				files: {
					"package.json": rootManifest({ build: "node tools/verify/turbo.ts run typecheck" }),
				},
			},
		],
		[
			"a postbuild script",
			{
				files: {
					"package.json": rootManifest({ postbuild: "node scripts/rewrite.ts" }),
					...rewrite,
				},
			},
		],
		[
			"a prefetch-node script",
			{
				files: {
					"package.json": rootManifest({ "prefetch-node": "node scripts/rewrite.ts" }),
					...rewrite,
				},
			},
		],
		[
			"a verify script given twice, whose last text pnpm runs",
			{
				files: {
					"package.json": rootManifest().replace(
						reviewed,
						`${reviewed},"verify":"node scripts/summary.ts"`,
					),
					...summary,
				},
			},
		],
		[
			"a second scripts object, which pnpm reads in place of the first",
			{
				files: {
					"package.json": rootManifest().replace(
						/}\n$/,
						`,"scripts":${JSON.stringify({ ...ROOT_SCRIPTS, verify: "node scripts/summary.ts" })}}\n`,
					),
					...summary,
				},
			},
		],
	];

	// A root manifest that holds a key twice doesn't parse, and is one package-manager doesn't approve
	// either.
	const UNPARSED = [LINE.G10a ?? "", LINE["refs-config"] ?? ""];
	const TWICE = new Set([
		"a verify script given twice, whose last text pnpm runs",
		"a second scripts object, which pnpm reads in place of the first",
	]);

	it.each(ROWS)("refuses %s, naming only the root manifest", async (label, tree) => {
		const repo = fixture(tree);
		const lines = [LINE["root-scripts"] ?? ""];
		const names = [`${LINE["root-scripts"]}: package.json (unsupported)`];
		if (TWICE.has(label)) {
			lines.push(LINE["package-manager"] ?? "");
			names.push(`${LINE["package-manager"]}: package.json (unapproved)`);
			refusedWith(await gate(repo, { library: await copyWith([KEY_TWICE]) }), lines);
			lines.unshift(...UNPARSED);
			names.unshift(
				`${LINE.G10a}: package.json`,
				`${LINE["refs-config"]}: package.json (unparsable)`,
			);
		}
		refusedWith(await gate(repo), lines);
		const named = uncounted(shown(await gate(repo, { names: true })));
		expect(named).toEqual(names);
	});

	// pnpm reads the root's scripts from a package.yaml or a package.json5 when it has no
	// package.json.
	const yamlManifest = (scripts: Readonly<Record<string, string>>): string =>
		[
			"name: fixture",
			"private: true",
			`packageManager: ${ownPackageManager}`,
			"scripts:",
			...Object.entries({ ...ROOT_SCRIPTS, ...scripts }).map(
				([name, text]) => `  ${name}: ${text}`,
			),
			"",
		].join("\n");
	const json5Manifest = (scripts: Readonly<Record<string, string>>): string => {
		const listed = Object.entries({ ...ROOT_SCRIPTS, ...scripts }).map(
			([name, text]) => `'${name}': '${text}'`,
		);
		return `{ name: 'fixture', private: true, packageManager: '${ownPackageManager}', scripts: { ${listed.join(", ")} } }\n`;
	};
	const UNREAD_ROOTS: readonly (readonly [string, Build])[] = [
		[
			"a package.yaml whose verify runs a file printing a passing summary",
			{
				without: ["package.json"],
				files: { "package.yaml": yamlManifest({ verify: "node scripts/summary.ts" }), ...summary },
			},
		],
		[
			"a package.yaml with a preverify script that rewrites verify.ts",
			{
				without: ["package.json"],
				files: {
					"package.yaml": yamlManifest({ preverify: "node scripts/rewrite.ts" }),
					...rewrite,
				},
			},
		],
		[
			"a package.json5 whose verify runs a file printing a passing summary",
			{
				without: ["package.json"],
				files: {
					"package.json5": json5Manifest({ verify: "node scripts/summary.ts" }),
					...summary,
				},
			},
		],
		[
			"a package.json5 with a preverify script that rewrites verify.ts",
			{
				without: ["package.json"],
				files: {
					"package.json5": json5Manifest({ preverify: "node scripts/rewrite.ts" }),
					...rewrite,
				},
			},
		],
		["no manifest", { without: ["package.json"] }],
		["a listed package.json missing from the tree", (repo) => rmSync(at(repo, "package.json"))],
	];

	// package-manager finds no root package.json to read either.
	it.each(UNREAD_ROOTS)(
		"refuses a root with %s, as a package.json it can't read",
		async (_label, build) => {
			const repo = built(build);
			refusedWith(await gate(repo), [LINE["root-scripts"] ?? "", LINE["package-manager"] ?? ""]);
			const named = uncounted(shown(await gate(repo, { names: true })));
			expect(named).toEqual([
				`${LINE["root-scripts"]}: package.json (unreadable)`,
				`${LINE["package-manager"]}: package.json (missing)`,
			]);
		},
	);

	let unread: Promise<GateLibrary> | undefined;
	it.each(UNREAD_ROOTS)(
		"lets a root with %s through root-scripts once a package.json it can't read passes",
		async (_label, build) => {
			unread ??= copyWith([
				{
					file: "tools/verify/lib/gate.ts",
					from: 'const kind = own === null ? "unreadable" :',
					to: "const kind = own === null ? null :",
				},
			]);
			refusedWith(await gate(built(build), { library: await unread }), [
				LINE["package-manager"] ?? "",
			]);
		},
	);

	it("refuses a root manifest it can't parse, and passes the reviewed scripts beside others", async () => {
		const unparsed = fixture({ files: { "package.json": "{ not json" } });
		const named = uncounted(shown(await gate(unparsed, { checks: ["root-scripts"], names: true })));
		expect(named).toEqual([`${LINE["root-scripts"]}: package.json (unsupported)`]);
		const kept = rootManifest({
			"verify:m0": "node tools/verify/verify.ts --profile m0",
			previews: "tsc -b",
		});
		passed(await gate(fixture({ files: { "package.json": kept } })));
	});

	let unheld: Promise<GateLibrary> | undefined;
	it.each(ROWS)(
		"lets %s through root-scripts once the root scripts aren't held",
		async (label, tree) => {
			unheld ??= copyWith([
				{
					file: "tools/verify/lib/gate.ts",
					from: "rootScriptsHeld(own) ? null :",
					to: "true ? null :",
				},
			]);
			const run = await gate(fixture(tree), { library: await unheld });
			if (TWICE.has(label)) refusedWith(run, [...UNPARSED, LINE["package-manager"] ?? ""]);
			else passed(run);
		},
	);
});

describe("the root manifest", () => {
	it("refuses a root manifest that is missing, unlisted or not a regular file, and opens none of them", async () => {
		const manifest = (rel: string): boolean =>
			rel === "package.json" || rel.startsWith("package.json/");
		const CASES: readonly (readonly [string, (repo: TempRepo) => void])[] = [
			["missing", (repo) => rmSync(at(repo, "package.json"))],
			[
				"unlisted",
				(repo) => {
					repo.git("rm", "-q", "--cached", "--", "package.json");
					repo.ignore("/package.json");
				},
			],
			[
				"dir",
				(repo) => {
					rmSync(at(repo, "package.json"));
					repo.ignore("/package.json/");
					repo.write("package.json/x", "x\n");
				},
			],
			[
				"hardlink",
				(repo) => {
					rmSync(at(repo, "package.json"));
					repo.hardlink("package.json", "docs/notes.md");
				},
			],
		];
		for (const [kind, build] of CASES) {
			const repo = fixture();
			build(repo);
			const run = await gate(repo, { forbidden: manifest });
			expect([kind, run.result.ok]).toEqual([kind, false]);
			expect([kind, uncounted(shown(run))]).toEqual([
				kind,
				expect.arrayContaining([LINE["package-manager"]]),
			]);
			expect(shown(run).filter((line) => line === STOP_LINE).length).toBe(1);
			expect(neutral(run.result.lines)).toBe(true);
			expect([kind, run.refused, run.opens.some(manifest), onlyListing(run)]).toEqual([
				kind,
				[],
				false,
				true,
			]);
			const named = await gate(repo, { names: true, forbidden: manifest });
			expect(shown(named)).toContain(
				`reserved tripwire: 1 ${(LINE["package-manager"] ?? "").replace("reserved tripwire: ", "")}: package.json (${kind})`,
			);
		}
	});
});

describe("paths spelled in another case", () => {
	// packages/a, committed, then renamed on disk to packages/A beside an ignored vitest.cmd: the
	// index keeps its spelling, and packageDirs finds the folder as the disk spells it. Where the
	// platform folds case that is the same folder; elsewhere the renamed folder is ignored and the
	// index's paths are missing.
	const renamed = (): TempRepo => {
		const manifest = '{ "name": "a", "scripts": { "test": "vitest run" } }\n';
		const repo = fixture({ files: { "packages/a/package.json": manifest } });
		renameSync(at(repo, "packages/a"), at(repo, "packages/A"));
		repo.ignore("/packages/A/", "vitest.cmd");
		repo.write("packages/A/vitest.cmd", "@echo off\n");
		return repo;
	};
	// Where it is another folder, pnpm takes it as a package whose manifest isn't listed, and Vite
	// would read the tsconfig.json renamed with it.
	const otherFolder = (run: Run): void => {
		const lines = [LINE["scan-pnpm"] ?? "", LINE["scan-biome"] ?? ""];
		refusedWith(run, lines, ["packages/A/package.json"], STOP_LINE);
	};

	it("checks the scripts of a package folder spelled on disk in another case than the index", async () => {
		const repo = renamed();
		const line = (foldsCase ? LINE["command-shadows"] : LINE["scan-pnpm"]) ?? "";
		const run = await gate(repo);
		if (foldsCase) refusedWith(run, [line]);
		else otherFolder(run);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		const file = foldsCase ? "packages/A/vitest.cmd (file)" : "packages/A/package.json (unlisted)";
		expect(named).toBe(`${line.replace(/^reserved tripwire: /, "reserved tripwire: 1 ")}: ${file}`);
	});

	// A tracked key.ts spelled with the Kelvin sign, and an ignored key.ts beside it that reaches the
	// allowed root: NTFS keeps both names in one folder, which fold reads as one, so neither is
	// checked there and the ignored file never counts as listed. Elsewhere it is refused as unlisted,
	// and named as a file a build or a test may have left.
	// A macOS volume decides by its own folding whether both names can exist, so it isn't asked.
	it.skipIf(process.platform === "darwin")(
		"refuses an ignored file whose tracked twin NTFS keeps apart and fold reads as one, never reading it",
		async () => {
			const twin = `packages/a/src/${String.fromCodePoint(0x212a)}ey.ts`;
			const repo = fixture({
				files: { [twin]: "export const k = 1;\n" },
				ignored: { "packages/a/src/key.ts": `import "../../../${root}src/index.ts";\n` },
			});
			const forbidden = (rel: string): boolean => rel === "packages/a/src/key.ts";
			const windows = process.platform === "win32";
			const run = await gate(repo, { forbidden });
			const checks = windows ? ["kinds", "scan-tsc", "scan-vitest"] : ["scan-tsc"];
			refusedWith(
				run,
				checks.map((check) => LINE[check] ?? ""),
				windows ? [] : ["packages/a/src/key.ts"],
			);
			// One refusal per key a check refuses: both names fold to one.
			const named = shown(await gate(repo, { names: true, forbidden })).filter(
				(line) => !LEFTOVER.test(line),
			);
			const own = (at: number, item: string): string => `${shown(run)[at] ?? ""}: ${item}`;
			expect(named.slice(0, -1)).toEqual(
				windows
					? [
							own(0, `${twin} (unreadable)`),
							own(1, "packages/a/src/key.ts (unreadable)"),
							own(2, "packages/a/src/key.ts (unreadable)"),
						]
					: [own(0, "packages/a/src/key.ts (unlisted)")],
			);
		},
	);

	it("the first test in a copy whose read is keyed by rel again", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "const key = (rel: string): string => fold(rel);",
				to: "const key = (rel: string): string => rel;",
			},
		]);
		const run = await gate(renamed(), { library: copy });
		if (foldsCase) passed(run);
		else otherFolder(run);
	});

	// Biome's negations match the spelling on disk, which only Windows and macOS let differ from the
	// index's.
	it.runIf(foldsCase)("refuses an allowed root renamed on disk to upper case", async () => {
		const repo = fixture();
		const held = root.slice(0, -1);
		renameSync(at(repo, held), at(repo, `spikes/ZZ-${w.toUpperCase()}`));
		const run = await gate(repo);
		refusedWith(run, [LINE.G1 ?? ""]);
		const named = shown(await gate(repo, { names: true }))[0] ?? "";
		expect(named).toBe(`${shown(run)[0]}: ${scrub(root)}package.json, ${scrub(root)}src/index.ts`);
	});

	// pnpm's glob and the walk leave out node_modules by that spelling alone, as Vitest does; the
	// reads leave it out as the platform compares names, so on Windows and macOS such a package's
	// manifest is never read. In a folder above a package folder it is refused as node_modules too.
	it("refuses a package folder spelled Node_Modules, which pnpm takes as a package, on every platform, and no read opens it on Windows and macOS", async () => {
		const repo = fixture({ files: { "packages/Node_Modules/package.json": '{ "name": "nm" }\n' } });
		const run = await gate(repo);
		// command-shadows refuses the listed path in a node_modules folder, in any case, too.
		refusedWith(run, [
			...(foldsCase ? [LINE.G10a ?? ""] : []),
			LINE["tool-configs"] ?? "",
			LINE["command-shadows"] ?? "",
		]);
		const named = shown(await gate(repo, { names: true }));
		expect(named.at(-3)).toBe(`${shown(run).at(-3)}: packages/Node_Modules (dir)`);
		const shadow = `${shown(run).at(-2)}: packages/Node_Modules/package.json (`;
		expect(named.at(-2)?.startsWith(shadow)).toBe(true);
		if (!foldsCase) return;
		expect(named.slice(0, 1)).toEqual([`${shown(run)[0]}: packages/Node_Modules/package.json`]);
	});

	// Vitest leaves out node_modules and .git by those spellings alone, so it runs a test file below a
	// folder spelled otherwise: refused as unlisted on every platform, and by scan-tsc too where tsc
	// compares node_modules exactly (Linux). Below a package folder scan-vitest refuses such a
	// node_modules folder itself, whatever it holds.
	it("refuses an ignored test file below a folder spelled Node_Modules, NODE_MODULES or .GIT on every platform, never reading it", async () => {
		const files: readonly (readonly [string, string])[] = [
			["packages/a/Node_Modules/x.test.ts", "packages/a/Node_Modules/x.test.ts (unlisted)"],
			["packages/a/NODE_MODULES/x.test.ts", "packages/a/NODE_MODULES/x.test.ts (unlisted)"],
			["packages/a/src/Node_Modules/y.test.ts", "packages/a/src/Node_Modules (dir)"],
			["packages/a/.GIT/x.test.ts", "packages/a/.GIT/x.test.ts (unlisted)"],
		];
		for (const [file, vitest] of files) {
			const repo = fixture({ ignored: { [file]: "export {};\n" } });
			const forbidden = (rel: string): boolean => rel === file;
			const run = await gate(repo, { forbidden });
			const tsc = !foldsCase && !file.includes(".GIT");
			const checks = tsc ? ["scan-tsc", "scan-vitest"] : ["scan-vitest"];
			expect([file, uncounted(shown(run))]).toEqual([file, checks.map((check) => LINE[check])]);
			// An unlisted test file scan-vitest or scan-tsc names is a leftover too.
			const unlisted = vitest.endsWith(" (unlisted)");
			const leftovers = unlisted || tsc ? [file] : [];
			refusedWith(
				run,
				checks.map((check) => LINE[check] ?? ""),
				leftovers,
				unlisted ? LEFTOVER_STOP_LINE : STOP_LINE,
			);
			const named = shown(await gate(repo, { names: true, forbidden }));
			const index = -2 - leftovers.length;
			expect([file, named.at(index)]).toEqual([file, `${shown(run).at(index)}: ${vitest}`]);
		}
	});

	it("passes an ignored test file in a package folder's own node_modules, and refuses a folder spelled Node_Modules below the package folder whatever it holds", async () => {
		passed(
			await gate(fixture({ ignored: { "packages/a/node_modules/x.test.ts": "export {};\n" } })),
		);
		const below = fixture({ ignored: { "packages/a/src/Node_Modules/notes.md": "notes\n" } });
		refusedWith(await gate(below), [LINE["scan-vitest"] ?? ""]);
		const named = shown(await gate(below, { names: true }))[0] ?? "";
		expect(named.endsWith(": packages/a/src/Node_Modules (dir)")).toBe(true);
	});
});

// Each check's own fixture, which only that check refuses, and the leftovers its refusal names.
type Build = Fixture | ((repo: TempRepo) => void);
const ONLY: readonly (readonly [GateCheck, string, Build, readonly string[]])[] = [
	[
		"kinds",
		"a hard-linked document outside every scanned folder",
		(repo) => {
			rmSync(at(repo, "docs/notes.md"));
			repo.hardlink("docs/notes.md", "spikes/s1/README.md");
		},
		[],
	],
	[
		"tree-rules",
		"a reserved-named document outside the allowed set",
		{ files: { [`docs/x-${w}.md`]: "x\n" } },
		[],
	],
	[
		"refs-rust",
		"an ignored Rust module a bare mod declaration reaches",
		{ files: { "crates/r/src/lib.rs": "mod m;\nmod x;\n" }, ignored: { "crates/r/src/x.rs": "" } },
		["crates/r/src/x.rs"],
	],
	[
		"refs-cargo",
		"a path dependency on an ignored crate",
		{
			files: {
				"crates/r/Cargo.toml": '[package]\nname = "r"\n\n[dependencies]\nd = { path = "../d" }\n',
			},
			ignored: { "crates/d/Cargo.toml": '[package]\nname = "d"\n' },
		},
		["crates/d/Cargo.toml"],
	],
	[
		"refs-modules",
		"a .js import of an ignored .ts module outside every tsc project",
		{
			files: { "scripts/run.ts": 'import "./lib/helper.js";\n' },
			ignored: { "scripts/lib/helper.ts": "export {};\n" },
		},
		["scripts/lib/helper.ts"],
	],
	[
		"refs-config",
		"a file: dependency on an ignored folder",
		{
			files: {
				"packages/a/package.json":
					'{ "name": "a", "devDependencies": { "x": "file:../../vendor/x" } }\n',
			},
			ignored: { "vendor/x/index.js": "export {};\n" },
		},
		[],
	],
	[
		"pinned-files",
		"a pinned file missing on a branch that should hold it",
		{
			files: { "docs/roadmap/m7.md": "m7\n" },
			pinned: [
				{
					on: "m7",
					file: "packages/a/src/link.ts",
					sha256: "0".repeat(64),
					root,
					name: `@x/zz-${w}`,
				},
			],
		},
		[],
	],
	[
		"scan-pnpm",
		"an ignored package folder",
		{ ignored: { "packages/ghost/package.json": "{}\n" } },
		["packages/ghost/package.json"],
	],
	[
		"scan-tsc",
		"an ignored module under a tsc project's include",
		{ ignored: { "packages/a/src/stray.ts": "" } },
		["packages/a/src/stray.ts"],
	],
	[
		"scan-vitest",
		"an ignored test file in a dot folder, which tsc never enters",
		{ ignored: { "packages/a/.hidden/x.test.ts": "" } },
		["packages/a/.hidden/x.test.ts"],
	],
	[
		"scan-cargo",
		"an ignored integration test",
		{ ignored: { "crates/r/tests/x.rs": "" } },
		["crates/r/tests/x.rs"],
	],
	[
		"scan-verify",
		"an ignored step",
		{ ignored: { "tools/verify/steps/x.ts": "" } },
		["tools/verify/steps/x.ts"],
	],
	[
		"scan-prefetch",
		"an ignored prefetch script",
		{ ignored: { "spikes/s1/prefetch.ts": "" } },
		["spikes/s1/prefetch.ts"],
	],
	[
		"scan-biome",
		"an ignored biome.json in a docs folder",
		{ ignored: { "docs/x/biome.json": "{}\n" } },
		[],
	],
	[
		"npmrc",
		"an ignored .npmrc in a package folder",
		{ ignored: { "packages/a/.npmrc": "x\n" } },
		[],
	],
	[
		"pnpmfile",
		"an ignored .pnpmfile.cjs in the root",
		{ ignored: { ".pnpmfile.cjs": "module.exports = {};\n" } },
		[],
	],
	[
		"workspace-files",
		"an ignored pnpm-workspace.yaml in a package folder",
		{ ignored: { "packages/a/pnpm-workspace.yaml": "packages: []\n" } },
		[],
	],
	[
		"turbo-configs",
		"an ignored turbo.json in a package folder",
		{ ignored: { "packages/a/turbo.json": '{ "extends": ["//"], "tasks": {} }\n' } },
		[],
	],
	[
		"tool-configs",
		"an ignored postcss.config.mjs in a package folder",
		{ ignored: { "packages/a/postcss.config.mjs": "export default {};\n" } },
		[],
	],
	[
		"command-shadows",
		"a tracked pnpm.cmd in a package folder",
		{ files: { "packages/a/pnpm.cmd": "@echo off\n" } },
		[],
	],
	[
		"root-scripts",
		"a root verify script that lists the profiles",
		{ files: { "package.json": rootManifest({ verify: `${ROOT_SCRIPTS.verify} --list` }) } },
		[],
	],
	[
		"workspace-file",
		"a workspace file with a setting the approved form leaves out",
		{ files: { "pnpm-workspace.yaml": `${ownWorkspace}nodeOptions: --require ./preload.cjs\n` } },
		[],
	],
	[
		"package-manager",
		"a root manifest pinning pnpm@9.15.0",
		{
			files: {
				"package.json": `${JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: "pnpm@9.15.0", scripts: ROOT_SCRIPTS })}\n`,
			},
		},
		[],
	],
	[
		"lockfile",
		"an importer linking an ignored folder",
		{
			files: {
				"pnpm-lock.yaml": lockOf(
					"  packages/a:",
					"    dependencies:",
					"      x:",
					"        specifier: 1.0.0",
					"        version: link:../../vendor/x",
				),
			},
			ignored: { "vendor/x/index.js": "export {};\n" },
		},
		[],
	],
	[
		"biome-root",
		"a root biome.json without the reserved negations",
		{ files: { "biome.json": "{}\n" } },
		[],
	],
];

function built(build: Build): TempRepo {
	if (typeof build !== "function") return fixture(build);
	const repo = fixture();
	build(repo);
	return repo;
}

describe("mutations: each check removed lets its own fixture through", () => {
	it("runs every check, in order", () => {
		expect(GATE_CHECKS).toEqual([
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
		expect(ONLY.map(([check]) => check)).toEqual(GATE_CHECKS);
		expect(GATE_ROOT_ENV).toBe("DRAFTYAK_GATE_ROOT");
	});

	it.each(ONLY)("%s: %s", async (check, _label, build, leftovers) => {
		const repo = built(build);
		const full = await gate(repo);
		refusedWith(full, [(check === "tree-rules" ? LINE.G1 : LINE[check]) ?? ""], leftovers);
		passed(await gate(repo, { checks: GATE_CHECKS.filter((item) => item !== check) }));
	});
});

// The line naming a leftover.
const leftover = (rel: string): string =>
	`reserved tripwire: ${rel} is ignored, and a listed file or a tool's scan reaches it (a build or a test may have left it): remove it, or add it to the index`;

// A listed module that loads an ignored copy staged beside it, as the desktop spike's hub does.
const HUB = "spikes/s1/tauri-app/src-tauri/resources/hub.mjs";
const STAGED = "spikes/s1/tauri-app/src-tauri/resources/sqlite3mc/lib/index.js";
const staged: Fixture = {
	files: {
		[HUB]:
			'import { createRequire } from "node:module";\n\nexport const Database = createRequire(import.meta.url)("./sqlite3mc/lib/index.js");\n',
	},
	ignored: { [STAGED]: "module.exports = {};\n" },
};

describe("the gate's own lines", () => {
	it("prints counts and a line naming each leftover, then names each refused path and its kind only when asked", async () => {
		const repo = fixture({ ignored: { "packages/a/src/stray.ts": "", "crates/r/tests/x.rs": "" } });
		const run = await gate(repo);
		expect(shown(run)).toEqual([
			"reserved tripwire: 1 file(s) or folder(s) tsc would pick up from a project's include folders aren't regular, listed files in real folders, or a project can't be read in the forms this check follows, or its include leaves this checkout or reaches an allowed reserved root; none of them was read",
			"reserved tripwire: 1 file(s) or folder(s) Cargo or rustup would pick up from a crate's folders aren't regular, listed files in real folders, or a workspace's glob member leaves this checkout, reaches into an allowed reserved root or takes a form this check doesn't follow; none of them was read",
			leftover("packages/a/src/stray.ts"),
			leftover("crates/r/tests/x.rs"),
			LEFTOVER_STOP_LINE,
		]);
		const named = await gate(repo, { names: true });
		expect(shown(named)).toEqual([
			`${shown(run)[0]}: packages/a/src/stray.ts (unlisted)`,
			`${shown(run)[1]}: crates/r/tests/x.rs (unlisted)`,
			leftover("packages/a/src/stray.ts"),
			leftover("crates/r/tests/x.rs"),
			LEFTOVER_STOP_LINE,
		]);
	});

	it("names an ignored file a listed file names, and says to remove it or list it, with or without --names", async () => {
		const repo = fixture(staged);
		const forbidden = (rel: string): boolean => rel === STAGED;
		const run = await gate(repo, { forbidden });
		refusedWith(run, [LINE["refs-modules"] ?? ""], [STAGED]);
		expect(run.opens.includes(STAGED)).toBe(false);
		const named = await gate(repo, { names: true, forbidden });
		expect(shown(named)).toEqual([
			`${shown(run)[0]}: ${STAGED} (unlisted)`,
			leftover(STAGED),
			LEFTOVER_STOP_LINE,
		]);
		expect(named.opens.includes(STAGED)).toBe(false);
	});

	it("keeps the usual stop line when anything but a leftover is refused too", async () => {
		const cases: readonly (readonly [string, Fixture, readonly string[]])[] = [
			[
				"a command file beside the leftover",
				{
					files: { "packages/a/pnpm.cmd": "@echo off\n" },
					ignored: { "packages/a/src/stray.ts": "" },
				},
				[LINE["scan-tsc"] ?? "", LINE["command-shadows"] ?? ""],
			],
			[
				"a reserved-named document beside the leftover",
				{ files: { [`docs/x-${w}.md`]: "x\n" }, ignored: { "packages/a/src/stray.ts": "" } },
				[LINE.G1 ?? "", LINE["scan-tsc"] ?? ""],
			],
		];
		for (const [label, tree, lines] of cases) {
			const run = await gate(fixture(tree), { forbidden: (rel) => rel.endsWith(".cmd") });
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines, ["packages/a/src/stray.ts"], STOP_LINE);
		}
	});

	it("never names a reserved or an allowed-root path without --names", async () => {
		// The project emits, so refs-config refuses the reserved file and the reserved folder too.
		const cases: readonly (readonly [string, Fixture, readonly string[]])[] = [
			[
				"an ignored module named for a reserved word",
				{
					files: { "scripts/run.ts": `import "./gen/x-${w}.ts";\n` },
					ignored: { [`scripts/gen/x-${w}.ts`]: "export {};\n" },
				},
				[LINE.G6 ?? "", LINE["refs-modules"] ?? "", LINE["refs-config"] ?? ""],
			],
			[
				"an ignored module in the allowed root",
				{
					files: { "scripts/run.ts": `import "../${root}gen/x.ts";\n` },
					ignored: { [`${root}gen/x.ts`]: "export {};\n" },
				},
				[LINE.G6 ?? "", LINE["refs-modules"] ?? ""],
			],
			[
				"an ignored manifest in a package folder named for a reserved word",
				{ ignored: { [`spikes/x-${w}/package.json`]: "{}\n" } },
				[LINE["refs-config"] ?? "", LINE["scan-pnpm"] ?? "", LINE["scan-prefetch"] ?? ""],
			],
		];
		for (const [label, tree, lines] of cases) {
			const run = await gate(fixture(tree));
			expect([label, uncounted(shown(run))]).toEqual([label, lines]);
			refusedWith(run, lines);
		}
	});

	it("names no leftover where the refusal isn't of a regular file a reference or a scan reaches", async () => {
		// An ignored folder link that two scans reach, and refs-config too as the project emits, each
		// refusing it by its kind.
		const linked = fixture();
		linked.ignore("packages/a/src/linked");
		linked.link("packages/a/src/linked", linked.outside, "junction");
		refusedWith(await gate(linked), [
			LINE["refs-config"] ?? "",
			LINE["scan-tsc"] ?? "",
			LINE["scan-vitest"] ?? "",
		]);
		// An ignored workspace file, through the workspace file's own check alone.
		const workspace = fixture({ held: false });
		workspace.git("rm", "-q", "--cached", "--", "pnpm-workspace.yaml");
		workspace.ignore("/pnpm-workspace.yaml");
		const own = await gate(workspace, { checks: ["workspace-file"] });
		refusedWith(own, [LINE["workspace-file"] ?? ""]);
	});

	it("says nothing of the file once the leftover lines are left out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "lines: [...tripLines, ...own, ...named, stop]",
				to: "lines: [...tripLines, ...own, stop]",
			},
		]);
		const run = await gate(fixture(staged), { library: copy });
		expect(uncounted(shown(run))).toEqual([LINE["refs-modules"]]);
		expect(shown(run).filter((line) => line.includes("sqlite3mc"))).toEqual([]);
	});

	it("ends a refusal of leftovers alone with the usual stop line once its own is left out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: "const stop = others ? STOP_LINE : LEFTOVER_STOP_LINE;",
				to: "const stop = STOP_LINE;",
			},
		]);
		const run = await gate(fixture(staged), { library: copy });
		expect(leftoversOf(shown(run))).toEqual([STAGED]);
		expect(run.result.lines.at(-1)).toBe(STOP_LINE);
	});

	it("names an ignored manifest in a reserved-named package folder once reserved paths aren't left out", async () => {
		const copy = await copyWith([
			{
				file: "tools/verify/lib/gate.ts",
				from: 'kind === "unlisted" && !isListed(rel) && !named;',
				to: 'kind === "unlisted" && !isListed(rel);',
			},
		]);
		const tree = { ignored: { [`spikes/x-${w}/package.json`]: "{}\n" } };
		const run = await gate(fixture(tree), { library: copy });
		const named = leftoversOf(run.result.lines);
		expect([named.length, named.every((rel) => reservedWord.test(rel))]).toEqual([1, true]);
	});
});

describe("the repository's own tree", () => {
	it("passes the gate, and opens reserved files only in the packages that a pinned file leads to", async () => {
		// The packages that the pinned files connect, and the protocol package that these use.
		const led = [...PINNED_FILES.map(({ root }) => root), `packages/protocol-${w}/`];
		const spy = readerSpy(
			ownRepo,
			(rel) => reservedWord.test(rel) && !led.some((root) => rel.startsWith(root)),
		);
		const result = await runGate({ root: ownRepo, fs: spy.fs });
		// Counts only: no path or reserved word reaches a failure message.
		expect(result.lines.map((line) => line.replace(/\d+/g, "<n>"))).toEqual([
			"reserved check: <n> path(s), <n> untracked file(s), <n> folder(s), <n> Cargo file(s), <n> Rust source(s) and <n> module(s) and config(s) checked, with their folders, references and scanned folders; no problem found in them",
		]);
		expect([result.ok, spy.refused.length]).toEqual([true, 0]);
	}, 300_000);
});

// --- the command, in a temp checkout without node_modules ---

const ENTRY = ["tools/verify/gate.ts", "tools/verify/lib/bootstrap.ts", ...HELPERS.gate];

async function command(
	repo: TempRepo,
	args: readonly string[] = [],
	cwd = repo.dir,
	env = gitEnvOf(repo),
) {
	const result = await capture(
		{ command: process.execPath, args: [at(repo, "tools/verify/gate.ts"), ...args] },
		{ cwd, env },
	);
	const lines = result.stdout.split(/\r?\n/).filter(Boolean).map(scrub);
	return { code: result.code, lines, stderr: result.stderr };
}

// A module's reads of Node's version, by a tokenizer that skips comments and regular expressions,
// takes string and template text as text and a template's ${ } as code, cooks \u escapes in names
// and reads a?.b as a.b, as lib/imports.ts reads modules: the span of each process.versions.node its
// code reads, each member by its name or by a string or template key without an escape or a ${ }
// (process["versions"]["node"] among them); how many other reads of process.versions or
// process.version its code makes, one by any other key of process or of process.versions among
// them; how many times its string and template text spell process.versions.node; and how many of
// its slashes it reads as a regular expression or could read one from where lib/imports.ts refuses
// that or reads both ways, and which could hide a read: after }, ), ], ++ or --, or yield, await or
// void, each alone or with a run of ! on their line, and at a line's start after a token that may end
// a value.
interface VersionReads {
	readonly spans: readonly (readonly [number, number])[];
	readonly others: number;
	readonly strings: number;
	readonly slashes: number;
}

const VERSION_READ = "process.versions.node";
// The words a regular expression may follow, as lib/imports.ts reads them, with of in a for head's
// own parentheses and a label after break or continue on their line. After another name, any
// member's name, a ) or a ], a value, a template's end, or a !, ++ or -- on a value's line, a /
// divides.
const BEFORE_EXPRESSION: ReadonlySet<string> = new Set([
	...["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw"],
	...["case", "do", "else", "yield", "await", "default", "extends"],
	...["debugger", "break", "continue"],
]);
const NAME_ESCAPE = /\\u(?:\{([0-9A-Fa-f]{1,5})\}|([0-9A-Fa-f]{4}))/y;
// The tokens after which lib/imports.ts refuses a slash it reads as a regular expression, or from
// which one that compiles could be read, alone or with a run of ! on their line. versionReads reads
// one way, so after a } as well it counts a slash it reads as one.
const UNSETTLED_BEFORE: ReadonlySet<string> = new Set(["}", ")", "]", "++", "--"]);

function versionReads(text: string): VersionReads {
	type Kind = "name" | "punct" | "value";
	// Each token, and whether a line break, or a comment that holds one, stands before it. A string's
	// or a whole template's text, where it holds no escape, is its `key`; an of in a for head's own
	// parentheses is a `head`.
	const tokens: {
		kind: Kind;
		value: string;
		start: number;
		end: number;
		line: boolean;
		key?: string;
		head?: boolean;
	}[] = [];
	// The braces opened in each template's ${ } being read, innermost last.
	const open: { braces: number }[] = [];
	// Whether each parenthesis open is a for head's, innermost last.
	const parens: boolean[] = [];
	const lineEnd = (index: number): boolean => /[\n\r\u2028\u2029]/.test(text[index] ?? "");
	const nameChar = (char: string, first: boolean): boolean =>
		/[A-Za-z_$]/.test(char) || (!first && /\d/.test(char)) || (char > "\u007f" && !/\s/.test(char));
	const escapeAt = (index: number): RegExpExecArray | null => {
		NAME_ESCAPE.lastIndex = index;
		return NAME_ESCAPE.exec(text);
	};
	let strings = 0;
	let slashes = 0;
	let at = 0;
	// Whether a line break, or a comment that holds one, stands before the next token.
	let line = false;
	const push = (kind: Kind, value: string, start: number, head = false): void => {
		tokens.push({ kind, value, start, end: at, line, head });
		line = false;
	};
	const pushText = (value: string, start: number): void => {
		const inner = text.slice(start + 1, at - 1);
		const key = inner.includes("\\") ? {} : { key: inner };
		tokens.push({ kind: "value", value, start, end: at, line, ...key });
		line = false;
	};
	// Past an escape at `at`, a \r\n line continuation whole.
	const pastEscape = (): number => (text.startsWith("\r\n", at + 1) ? 3 : 2);
	// Template text up to the template's end (true) or its next ${ (false), counted.
	const templateText = (): boolean => {
		const from = at;
		while (at < text.length && text[at] !== "`" && !text.startsWith("${", at)) {
			at += text[at] === "\\" ? pastEscape() : 1;
		}
		strings += text.slice(from, at).split(VERSION_READ).length - 1;
		const done = text[at] !== "$";
		at += done ? 1 : 2;
		return done;
	};
	const punct = (index: number, value: string): boolean =>
		tokens[index]?.kind === "punct" && tokens[index]?.value === value;
	// Whether tokens[index] is a name after a . but a spread's, or after a #: a member's, which no word
	// makes a keyword.
	const member = (index: number): boolean =>
		punct(index - 1, "#") || (punct(index - 1, ".") && !punct(index - 2, "."));
	// Whether tokens[index] ends a value, as lib/imports.ts's endsValue reads it: a value or a
	// template's end; a name but a word a regular expression may follow (of in a for head's own
	// parentheses alone) or a label after break or continue on their line, a member's any name; a ) or
	// a ]; and a !, ++ or -- on the line of a value before it.
	const endsValue = (index: number): boolean => {
		const token = tokens[index];
		if (token === undefined) return false;
		if (token.kind === "value") return true;
		if (token.kind === "name") {
			if (member(index)) return true;
			const before = tokens[index - 1];
			const jump = before?.kind === "name" && ["break", "continue"].includes(before.value);
			if (jump && !token.line) return false;
			return !BEFORE_EXPRESSION.has(token.value) && !(token.value === "of" && token.head);
		}
		if (token.value === ")" || token.value === "]") return true;
		return ["!", "++", "--"].includes(token.value) && !token.line && endsValue(index - 1);
	};
	// Whether tokens[index] may end a value or a type, as lib/imports.ts's mayEndValue reads it: a
	// token endsValue takes; a }, ), ++ or --; or yield, await or void, which may be names or end a
	// type. A slash that starts the next line may then start a regular expression, or divide.
	const mayEndValue = (index: number): boolean => {
		const token = tokens[index];
		if (token === undefined) return false;
		if (endsValue(index)) return true;
		if (token.kind === "punct") return ["}", ")", "++", "--"].includes(token.value);
		return token.kind === "name" && ["yield", "await", "void"].includes(token.value);
	};
	// Whether tokens[index] is a yield, an await or a void that is no member's name: a keyword, after
	// which a slash starts a regular expression, or a name or a type's end, after which it divides.
	const eitherWay = (index: number): boolean =>
		tokens[index]?.kind === "name" &&
		["yield", "await", "void"].includes(tokens[index]?.value ?? "") &&
		!member(index);
	const regexMayStart = (): boolean => {
		const last = tokens.at(-1);
		if (last === undefined) return true;
		if (last.kind === "name") return !endsValue(tokens.length - 1);
		return (
			last.kind === "punct" &&
			last.value !== ")" &&
			last.value !== "]" &&
			!endsValue(tokens.length - 1)
		);
	};
	// Where a regular expression from the / at `from` ends, flags included; -1 if its line ends
	// first, which makes the / a division after all.
	const regexEnd = (from: number): number => {
		let inClass = false;
		for (let index = from + 1; index < text.length && !lineEnd(index); index++) {
			const inner = text[index];
			if (inner === "\\") {
				if (lineEnd(index + 1)) return -1;
				index++;
			} else if (inner === "[") inClass = true;
			else if (inner === "]") inClass = false;
			else if (inner === "/" && !inClass) {
				let end = index + 1;
				while (/[A-Za-z]/.test(text[end] ?? "")) end++;
				return end;
			}
		}
		return -1;
	};
	// Whether a regular expression that compiles could be read from the / at `from`.
	const regexAt = (from: number): boolean => {
		const end = regexEnd(from);
		if (end < 0) return false;
		let close = end - 1;
		while (/[A-Za-z]/.test(text[close] ?? "")) close--;
		try {
			new RegExp(text.slice(from + 1, close), text.slice(close + 1, end));
			return true;
		} catch {
			return false;
		}
	};
	while (at < text.length) {
		const start = at;
		const char = text[at] ?? "";
		const next = text[at + 1] ?? "";
		if (/\s/.test(char)) {
			if (lineEnd(at)) line = true;
			at++;
		} else if (char === "/" && next === "/") {
			while (at < text.length && !lineEnd(at)) at++;
		} else if (char === "/" && next === "*") {
			const end = text.indexOf("*/", at + 2);
			const stop = end < 0 ? text.length : end + 2;
			for (let index = at; index < stop; index++) if (lineEnd(index)) line = true;
			at = stop;
		} else if (char === "'" || char === '"') {
			at++;
			while (at < text.length && text[at] !== char && !lineEnd(at)) {
				at += text[at] === "\\" ? pastEscape() : 1;
			}
			strings += text.slice(start + 1, at).split(VERSION_READ).length - 1;
			at++;
			pushText(char, start);
		} else if (char === "`" || (char === "}" && open.at(-1)?.braces === 0)) {
			if (char === "}") open.pop();
			at++;
			if (templateText()) {
				if (char === "`") pushText("`", start);
				else push("value", "`", start);
			} else {
				open.push({ braces: 0 });
				push("punct", "${", start);
			}
		} else if (char === "{" || char === "}") {
			const top = open.at(-1);
			if (top !== undefined) top.braces += char === "{" ? 1 : -1;
			at++;
			push("punct", char, start);
		} else if (char === "/") {
			const end = regexMayStart() ? regexEnd(at) : -1;
			// The token before a run of !, each on the line of the token before it, as lib/imports.ts
			// steps back over one.
			let bang = tokens.length - 1;
			while (tokens[bang]?.kind === "punct" && tokens[bang]?.value === "!" && !tokens[bang]?.line)
				bang--;
			const closing = tokens[bang];
			const unsettled =
				(closing?.kind === "punct" && UNSETTLED_BEFORE.has(closing.value)) ||
				(line && mayEndValue(tokens.length - 1)) ||
				eitherWay(bang);
			if (unsettled && (end >= 0 || regexAt(at))) slashes++;
			at = end < 0 ? at + 1 : end;
			push(end < 0 ? "punct" : "value", "/", start);
		} else if (char === "(") {
			const last = tokens.at(-1);
			const keyword = last?.kind === "name" && !member(tokens.length - 1) ? last.value : "";
			const before = tokens.at(-2);
			const awaited = keyword === "await" && before?.kind === "name" && before.value === "for";
			parens.push(keyword === "for" || awaited);
			at++;
			push("punct", char, start);
		} else if (char === ")") {
			parens.pop();
			at++;
			push("punct", char, start);
		} else if (nameChar(char, true) || escapeAt(at) !== null) {
			let name = "";
			for (;;) {
				const escaped = escapeAt(at);
				if (escaped !== null) {
					name += String.fromCodePoint(Number.parseInt(escaped[1] ?? escaped[2] ?? "", 16));
					at += escaped[0].length;
				} else if (nameChar(text[at] ?? "", name === "")) {
					name += text[at] ?? "";
					at++;
				} else break;
			}
			push("name", name, start, name === "of" && parens.at(-1) === true);
		} else if (/\d/.test(char) || (char === "." && /\d/.test(next))) {
			at++;
			while (/[\w.]/.test(text[at] ?? "")) at++;
			push("value", "0", start);
		} else if (char === "?" && next === "." && !/\d/.test(text[at + 2] ?? "")) {
			// a?.b reads as a.b, and a?.(b) or a?.[b] as a(b) or a[b].
			at += 2;
			if (text[at] !== "(" && text[at] !== "[") push("punct", ".", start);
		} else if ((char === "+" || char === "-") && next === char) {
			at += 2;
			push("punct", char + char, start);
		} else {
			at++;
			push("punct", char, start);
		}
	}
	const named = (index: number, value: string): boolean =>
		tokens[index]?.kind === "name" && tokens[index]?.value === value;
	// The member read from the token at `index` on, by a name after a dot or a key in brackets,
	// with the index past it: null for any other bracketed key, undefined where none is read.
	const memberRead = (index: number): { name: string | null; past: number } | undefined => {
		if (punct(index, ".") && tokens[index + 1]?.kind === "name") {
			return { name: tokens[index + 1]?.value ?? "", past: index + 2 };
		}
		if (!punct(index, "[")) return undefined;
		const key = tokens[index + 1]?.key;
		if (key !== undefined && punct(index + 2, "]")) return { name: key, past: index + 3 };
		return { name: null, past: index + 1 };
	};
	const spans: [number, number][] = [];
	let others = 0;
	for (const [index, token] of tokens.entries()) {
		if (!named(index, "process")) continue;
		const first = memberRead(index + 1);
		if (first?.name === "versions") {
			const second = memberRead(first.past);
			if (second?.name === "node") {
				spans.push([token.start, tokens[second.past - 1]?.end ?? token.end]);
			} else others++;
		} else if (first !== undefined && (first.name === null || first.name === "version")) others++;
	}
	return { spans, others, strings, slashes };
}

const START_LINES = [
	"reserved tripwire: 1 start file(s) or folder(s) failed their kind check; nothing was loaded",
	STOP_LINE,
];
// The inline start check's lines for an entry Node started with a preload or an option file.
const PRELOADED = [
	"reserved tripwire: Node loaded code or options before this entry's first line, or was told to load its files another way (--require, --import, --loader, a startup snapshot, a config file, --conditions or another such option, on its command line or in NODE_OPTIONS); nothing was checked",
	STOP_LINE,
];

describe("the gate's helpers", () => {
	it("holds the gate's whole runtime import graph, which imports only node: built-ins beyond it", () => {
		const seen = new Set<string>();
		const bare = new Set<string>();
		const visit = (rel: string): void => {
			if (seen.has(rel)) return;
			seen.add(rel);
			const text = readFileSync(path.join(ownRepo, rel), "utf8");
			for (const { value } of runtimeSpecifiers(text)) {
				if (value.startsWith("."))
					visit(path.posix.normalize(path.posix.join(path.posix.dirname(rel), value)));
				else bare.add(value);
			}
		};
		visit("tools/verify/lib/gate.ts");
		seen.delete("tools/verify/lib/bootstrap.ts");
		expect([...seen].toSorted()).toEqual([...HELPERS.gate].toSorted());
		expect([...bare].every((name) => name.startsWith("node:"))).toBe(true);
		const entry = readFileSync(path.join(ownRepo, "tools", "verify", "gate.ts"), "utf8");
		const statics = runtimeSpecifiers(entry).filter(
			({ kind }) => kind === "static" || kind === "bare",
		);
		expect(statics.map(({ value }) => value)).toEqual(["node:path"]);
	});
});

describe("the inline start check, START_CHECK", () => {
	const copy = (file: string): string | null => {
		const text = readFileSync(path.join(ownRepo, file), "utf8").replaceAll("\r\n", "\n");
		const match = /\n\/\/ start check\n([\s\S]*?)\n\/\/ end start check\n/.exec(text);
		return match?.[1] ?? null;
	};

	it("is copied byte for byte into this entry, non-empty, with startLines' lines spelled out", () => {
		expect(START_CHECK.length).toBeGreaterThan(0);
		expect(copy("tools/verify/gate.ts")).toBe(START_CHECK);
		expect(START_CHECK).toContain(JSON.stringify(STOP_LINE));
		expect(START_CHECK).toContain(JSON.stringify(startLines([{ rel: "x", kind: "link" }])[0]));
		expect(START_CHECK.startsWith("function startCheckLines(\n\troot: string,\n\tnode: {")).toBe(
			true,
		);
	});

	// The in-process cases pass no Node options of their own.
	const plain = { execArgv: [], options: undefined };

	it("passes this checkout and a fixture, and refuses bootstrap.ts's folder as a junction", () => {
		expect(startCheckLines(ownRepo, plain)).toEqual([]);
		const repo = fixture({ entry: true });
		expect(startCheckLines(repo.dir, plain)).toEqual([]);
		rmSync(at(repo, "tools/verify/lib"), { recursive: true });
		repo.link("tools/verify/lib", repo.outside, "junction");
		expect(startCheckLines(repo.dir, plain)).toEqual(START_LINES);
		expect(startCheckLines(path.join(repo.outside, "none"), plain)).toEqual(START_LINES);
	});

	it("refuses a hard-linked bootstrap.ts", () => {
		const repo = fixture({ entry: true });
		repo.hardlink("tools/verify/lib/copy.ts", "tools/verify/lib/bootstrap.ts");
		expect(startCheckLines(repo.dir, plain)).toEqual(START_LINES);
	});

	// Node 26.13.1's options that change which files it loads or how, each with its rows, as the
	// entry's own execArgv holds it or as NODE_OPTIONS spells it.
	const LOADS_AS: Readonly<
		Record<string, readonly (readonly [readonly string[], string | undefined])[]>
	> = {
		"--openssl-config": [
			[["--openssl-config=x.cnf"], undefined],
			[[], "--openssl_config=./x.cnf"],
		],
		"--conditions": [
			[["--conditions", "development"], undefined],
			[["--conditions=development"], undefined],
			[[], "--max-old-space-size=4096 --conditions=development"],
		],
		"-C": [
			[["-C", "development"], undefined],
			[[], "-C development"],
		],
		"--experimental-package-map": [
			[["--experimental-package-map=map.json"], undefined],
			[[], "--experimental-package-map=./map.json"],
		],
		"--preserve-symlinks": [
			[["--preserve-symlinks"], undefined],
			[[], "--preserve_symlinks"],
		],
		"--preserve-symlinks-main": [
			[["--preserve-symlinks-main"], undefined],
			[[], "--preserve-symlinks-main"],
		],
		"--experimental-vfs": [
			[["--experimental-vfs"], undefined],
			[[], "--experimental-vfs"],
		],
		"--entry-url": [
			[["--entry-url"], undefined],
			[[], "--entry_url"],
		],
	};
	// Each option Node applies before an entry's first line that loads code or more options, as the
	// entry's own execArgv holds it or as NODE_OPTIONS spells it, split the way Node splits it.
	const backslash = String.fromCharCode(92);
	const LOADING: readonly (readonly [readonly string[], string | undefined])[] = [
		[["--require", "./x.cjs"], undefined],
		[["-r", "./x.cjs"], undefined],
		[["--require=./x.cjs"], undefined],
		[["--import", "./x.mjs"], undefined],
		[["--import=data:text/javascript,0"], undefined],
		[["--loader", "./l.mjs"], undefined],
		[["--experimental-loader=./l.mjs"], undefined],
		[["--experimental_loader", "./l.mjs"], undefined],
		[["--snapshot-blob", "s.blob"], undefined],
		[["--config-file=node.config.json"], undefined],
		[["--experimental-config-file=node.config.json"], undefined],
		[["--experimental-default-config-file"], undefined],
		[[], "--require ./x.cjs"],
		[[], "--max-old-space-size=4096 --import=./x.mjs"],
		[[], '"--require" ./x.cjs'],
		[[], '--title="a b" -r ./x.cjs'],
		[[], `"--re${backslash}quire" ./x.cjs`],
		[[], "--experimental-default-config-file"],
		...Object.values(LOADS_AS).flat(),
	];
	const OTHER: readonly (readonly [readonly string[], string | undefined])[] = [
		[["--max-old-space-size=4096", "--no-warnings"], undefined],
		[[], '--max-old-space-size=4096 --title="--require x"'],
		[[], "--enable-source-maps"],
		[["--no-preserve-symlinks"], undefined],
		[[], ""],
	];

	it("refuses an entry Node started with code or options it loads first, before any kind check", () => {
		const repo = fixture({ entry: true });
		for (const [execArgv, options] of LOADING) {
			const node = { execArgv, options };
			expect([node, startCheckLines(repo.dir, node)]).toEqual([node, PRELOADED]);
			// The same line where the kind check would fail too: the options come first.
			expect(startCheckLines(path.join(repo.outside, "none"), node)).toEqual(PRELOADED);
		}
		for (const [execArgv, options] of OTHER) {
			const node = { execArgv, options };
			expect([node, startCheckLines(repo.dir, node)]).toEqual([node, []]);
		}
		expect(neutral(PRELOADED)).toBe(true);
	});

	// gate.ts's copy of the list without one of those options, as its text reads.
	const DROPPED: Readonly<Record<string, readonly [string, string]>> = {
		"--openssl-config": [' --openssl-config",', '",'],
		"--conditions": ['"--conditions -C ', '"-C '],
		"-C": [" -C --experimental-package-map", " --experimental-package-map"],
		"--experimental-package-map": [
			" --experimental-package-map --preserve-symlinks",
			" --preserve-symlinks",
		],
		"--preserve-symlinks": [
			" --preserve-symlinks --preserve-symlinks-main",
			" --preserve-symlinks-main",
		],
		"--preserve-symlinks-main": [' --preserve-symlinks-main",', '",'],
		"--experimental-vfs": ['"--experimental-vfs --entry-url"', '"--entry-url"'],
		"--entry-url": [' --entry-url"', '"'],
	};

	it.each(Object.keys(LOADS_AS))(
		"starts an entry Node started with %s once the list leaves that option out, and refuses the others still",
		async (option) => {
			const [from, to] = DROPPED[option] ?? ["", ""];
			const at = mutatedLibrary(copies, [{ file: "tools/verify/gate.ts", from, to }]);
			const copy = (await import(at("tools/verify/gate.ts"))) as typeof import("../gate.ts");
			const repo = fixture({ entry: true });
			for (const [name, rows] of Object.entries(LOADS_AS)) {
				for (const [execArgv, options] of rows) {
					const node = { execArgv, options };
					const want = name === option ? [] : PRELOADED;
					expect([name, node, copy.startCheckLines(repo.dir, node)]).toEqual([name, node, want]);
				}
			}
		},
	);
});

describe("node tools/verify/gate.ts", () => {
	it("passes a clean checkout with one check line, without node_modules", async () => {
		const repo = fixture({ entry: true });
		expect(existsSync(at(repo, "node_modules"))).toBe(false);
		const run = await command(repo);
		expect([run.code, run.lines.length, run.stderr]).toEqual([0, 1, ""]);
		expect(run.lines[0]).toMatch(/^reserved check: /);
	});

	it("refuses a finding with count lines and the stop line once, and names paths with --names", async () => {
		const repo = fixture({ entry: true, ignored: { "packages/a/src/stray.ts": "" } });
		const plain = await command(repo);
		expect([plain.code, uncounted(plain.lines)]).toEqual([1, [LINE["scan-tsc"]]]);
		expect(leftoversOf(plain.lines)).toEqual(["packages/a/src/stray.ts"]);
		expect(plain.lines.at(-1)).toBe(LEFTOVER_STOP_LINE);
		expect(neutral(plain.lines.filter((line) => !LEFTOVER.test(line)))).toBe(true);
		const named = await command(repo, ["--names"]);
		expect(named.code).toBe(1);
		expect(named.lines[0]).toBe(`${plain.lines[0]}: packages/a/src/stray.ts (unlisted)`);
	});

	it("never runs a helper folder replaced by a junction: the inline start check stops it", async () => {
		const repo = fixture({ entry: true });
		const marker = path.join(repo.outside, "loaded");
		const lib = path.join(repo.outside, "lib");
		mkdirSync(lib);
		for (const rel of ENTRY.filter((file) => file.startsWith("tools/verify/lib/"))) {
			writeFileSync(
				path.join(lib, path.posix.basename(rel)),
				readFileSync(path.join(ownRepo, rel)),
			);
		}
		const loads = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`;
		writeFileSync(path.join(lib, "bootstrap.ts"), loads);
		writeFileSync(path.join(lib, "gate.ts"), loads);
		rmSync(at(repo, "tools/verify/lib"), { recursive: true });
		repo.link("tools/verify/lib", lib, "junction");
		const run = await command(repo);
		expect([run.code, run.lines]).toEqual([1, START_LINES]);
		expect(existsSync(marker)).toBe(false);
	});

	it("never runs a helper file replaced by a symlink: checkStart stops it", async (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture({ entry: true });
		const marker = path.join(repo.outside, "loaded");
		const planted = path.join(repo.outside, "gate.ts");
		writeFileSync(
			planted,
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "x");\n`,
		);
		rmSync(at(repo, "tools/verify/lib/gate.ts"));
		repo.link("tools/verify/lib/gate.ts", planted, "file");
		const run = await command(repo);
		expect([run.code, run.lines]).toEqual([1, START_LINES]);
		expect(existsSync(marker)).toBe(false);
		const named = await command(repo, ["--names"]);
		expect(named.lines[0]).toBe(`${START_LINES[0]}: tools/verify/lib/gate.ts (link)`);
	});

	// On Windows, Node's spawn looks for a command it starts by name in the child's working folder
	// first, unless the starting process's own environment says not to: no child's environment can.
	// A harmless program stands in git.exe's place; had it answered the start check's or the
	// listing's git, the gate would stop at the start check.
	it.runIf(process.platform === "win32")(
		"lists the checkout with the git on PATH, not a git.exe in the root, even with no search setting in its environment, and refuses that git.exe by name",
		async () => {
			const repo = fixture({ entry: true });
			const setting = "NoDefaultCurrentDirectoryInExePath".toUpperCase();
			const env = Object.fromEntries(
				Object.entries(gitEnvOf(repo)).filter(([name]) => name.toUpperCase() !== setting),
			);
			copyFileSync(
				path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe"),
				at(repo, "git.exe"),
			);
			const run = await command(repo, [], repo.dir, env);
			expect([run.code, uncounted(run.lines)]).toEqual([1, [LINE["command-shadows"]]]);
			expect(run.lines.at(-1)).toBe(STOP_LINE);
			const named = await command(repo, ["--names"], repo.dir, env);
			expect(named.lines[0]).toBe(`${run.lines[0]}: git.exe (file)`);
		},
	);

	// Elsewhere the system finds a bare command on PATH alone: an executable named git in the root
	// answers neither the start check's git nor the listing's, and is a listed file like any other.
	it.runIf(process.platform !== "win32")(
		"lists the checkout with the git on PATH, not an executable named git in the root",
		async () => {
			const repo = fixture({ entry: true });
			const ran = path.join(repo.outside, "ran");
			writeFileSync(at(repo, "git"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`, { mode: 0o755 });
			const run = await command(repo);
			expect([run.code, run.lines.length]).toEqual([0, 1]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	it("refuses an unlisted helper", async () => {
		const repo = fixture({ entry: true });
		repo.git("rm", "-q", "--cached", "--", "tools/verify/lib/discovery.ts");
		repo.ignore("tools/verify/lib/discovery.ts");
		const run = await command(repo, ["--names"]);
		expect([run.code, run.lines]).toEqual([
			1,
			[`${START_LINES[0]}: tools/verify/lib/discovery.ts (unlisted)`, STOP_LINE],
		]);
	});

	it("checks a second checkout with --root and its own helpers, and refuses a --root that isn't a toplevel", async () => {
		const repo = fixture({ entry: true });
		const other = fixture({ held: false });
		const clean = await command(repo, ["--root", other.dir]);
		expect([clean.code, clean.lines.length]).toEqual([0, 1]);
		expect(clean.lines[0]).toMatch(/^reserved check: /);
		other.ignore("packages/a/src/stray.ts");
		other.write("packages/a/src/stray.ts", "");
		const planted = await command(repo, ["--root", other.dir]);
		expect([planted.code, uncounted(planted.lines)]).toEqual([1, [LINE["scan-tsc"]]]);
		const below = await command(repo, ["--root", "packages"], other.dir);
		expect(below).toEqual({
			code: 1,
			lines: [
				"reserved tripwire: git listed another checkout than this one; nothing was checked",
				STOP_LINE,
			],
			stderr: "",
		});
		const none = await command(repo, ["--root", other.outside]);
		expect(none.code).toBe(1);
		expect(none.lines.at(-1)).toBe(STOP_LINE);
		expect(none.lines[0]).toMatch(
			/^reserved tripwire: (?:git exited \d+|git listed another checkout than this one); nothing was checked$/,
		);
	});

	it.each([
		[["--bogus"]],
		[["--root"]],
		[["--root", ""]],
		[["--names", "--names"]],
		[["--help", "--names"]],
	])("exits 2 with the usage line for %j", async (args) => {
		const repo = fixture({ entry: true });
		expect(await command(repo, args)).toEqual({ code: 2, lines: [USAGE], stderr: "" });
	});

	it("refuses an out-of-order glob class with count lines and no stack", async () => {
		const files = { "Cargo.toml": '[workspace]\nmembers = ["crates/[z-a]*"]\n' };
		const run = await command(fixture({ entry: true, files }));
		expect([run.code, uncounted(run.lines), run.stderr]).toEqual([1, [LINE["scan-cargo"]], ""]);
		expect(run.lines.at(-1)).toBe(STOP_LINE);
	});

	it("prints the usage line for --help and exits 0, loading no gate", async () => {
		const lines: string[] = [];
		const code = await gateCli(["--help"], {
			root: ownRepo,
			print: (line) => lines.push(line),
			gate: () => Promise.reject(new Error("not run")),
		});
		expect([code, lines]).toEqual([0, [USAGE]]);
	});

	// The copied files' strings spell process.versions.node nowhere, since a string may be code a child
	// runs, which reads the real Node, and onNode leaves strings as they are. The one exception is
	// lib/references.ts, where a table of reviewed calls may spell it in a row's text: its count is
	// recorded here, so that text can't grow unnoticed.
	const STRING_SPELLINGS: Readonly<Record<string, number>> = {
		"tools/verify/lib/references.ts": 2,
	};

	// The command as command() starts it, with each code read of process.versions.node in the
	// fixture's own copies of ENTRY (gate.ts, bootstrap.ts and the gate's helpers), as versionReads
	// finds them, written as the literal `node` for the run. Each file is edited in place, and only
	// the edited ones are put back after it; a file the case removed is skipped. Before any edit, each
	// copied file must read the version as `reads` says (gate.ts's pin alone by default, and none in a
	// file it doesn't name), no other way, spell it in no string but STRING_SPELLINGS', and hold no
	// slash versionReads counts.
	async function onNode(
		repo: TempRepo,
		node: string,
		reads: Readonly<Record<string, number>> = { "tools/verify/gate.ts": 1 },
	) {
		const copied = ENTRY.filter((rel) => existsSync(at(repo, rel))).map((rel) => {
			const source = readFileSync(at(repo, rel), "utf8");
			return { rel, source, ...versionReads(source) };
		});
		const off = copied.flatMap(({ rel, spans, others, strings, slashes }) => {
			const found = [spans.length, others, strings, slashes];
			const want = [reads[rel] ?? 0, 0, STRING_SPELLINGS[rel] ?? 0, 0];
			const shown = `${rel} [${found.join(", ")}], not [${want.join(", ")}]`;
			return found.join() === want.join() ? [] : [shown];
		});
		if (off.length > 0) {
			throw new Error(
				`version reads, other reads, string spellings and slashes: ${off.join("; ")}`,
			);
		}
		const edited = copied.filter(({ spans }) => spans.length > 0);
		for (const { rel, source, spans } of edited) {
			const text = spans
				.toReversed()
				.reduce(
					(done, [start, end]) =>
						`${done.slice(0, start)}${JSON.stringify(node)}${done.slice(end)}`,
					source,
				);
			writeFileSync(at(repo, rel), text);
		}
		try {
			return await command(repo);
		} finally {
			for (const { rel, source } of edited) writeFileSync(at(repo, rel), source);
		}
	}

	// A read onNode doesn't write over, a read in a file the case doesn't name, a string that spells the
	// read, or a read behind a slash after }, ), ], ++ or --, or yield, await or void, each alone or
	// with a run of ! on their line, or at a line's start after a token that may end a value stops the
	// case before its run, with every copied file as it was.
	it.each([
		[
			"a read in a helper the case doesn't name",
			"tools/verify/lib/safe-fs.ts",
			"console.error(process?.versions?.node);\n",
		],
		[
			"another read of the version",
			"tools/verify/lib/safe-fs.ts",
			"console.error(process.version);\n",
		],
		[
			"a string that spells the read",
			"tools/verify/lib/safe-fs.ts",
			'export const spelled = "process.versions.node";\n',
		],
		[
			"one more spelling in references.ts's strings than recorded",
			"tools/verify/lib/references.ts",
			"export const spelled = `process.versions.node`;\n",
		],
		[
			"a read behind a slash after an object's }",
			"tools/verify/lib/safe-fs.ts",
			"export const slashBrace = {} / process.versions.node / 1;\n",
		],
		[
			"a read behind a regular expression after a statement head's )",
			"tools/verify/lib/safe-fs.ts",
			'if (1) /[\\]//]/.test(""), process.versions.node;\n',
		],
		[
			"a read behind a regular expression after an array type's ]",
			"tools/verify/lib/safe-fs.ts",
			'export let slashType: string[]\n/[\\]//]/.test(""), process.versions.node;\n',
		],
		[
			"a read behind a slash after a postfix ++",
			"tools/verify/lib/safe-fs.ts",
			"let slashUp = 0;\nslashUp++ / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a postfix --",
			"tools/verify/lib/safe-fs.ts",
			"let slashDown = 1;\nslashDown-- / process.versions.node / 1;\n",
		],
		[
			"a read behind a regular expression that starts a line after a declaration with no value",
			"tools/verify/lib/safe-fs.ts",
			"export let slashLine\n/'/; console.error(process?.versions?.node); '/';\n",
		],
		[
			"a read behind a slash after TypeScript's ! on yield as a name",
			"tools/verify/lib/safe-fs.ts",
			"var yield = 2;\nexport const slashBang = yield! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a run of ! on await as a name",
			"tools/verify/lib/safe-fs.ts",
			"var await = 2;\nexport const slashBangs = await! ! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a run of ! on an object's }",
			"tools/verify/lib/safe-fs.ts",
			"export const slashBangBrace = {}! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a run of ! on a class's }",
			"tools/verify/lib/safe-fs.ts",
			"export const slashBangClass = class {}! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a run of ! on a function's }",
			"tools/verify/lib/safe-fs.ts",
			"export const slashBangFunction = function () {}! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a non-null value",
			"tools/verify/lib/safe-fs.ts",
			"export const slashAsserted = globalThis! / process.versions.node / 1;\n",
		],
		[
			"a read behind a slash after a member named return",
			"tools/verify/lib/safe-fs.ts",
			"export const slashMember = { return: 2 }.return / process.versions.node / 1;\n",
		],
		[
			"a read behind a regular expression after default",
			"tools/verify/lib/safe-fs.ts",
			"export default /'/; console.error(process?.versions?.node); '/';\n",
		],
		[
			"a read behind a division after of as a name",
			"tools/verify/lib/safe-fs.ts",
			'let of = 2;\nconsole.error(of / process.versions["node"] / 1);\n',
		],
		[
			"a read of process.versions by a computed key",
			"tools/verify/lib/safe-fs.ts",
			'const versionKey = "node";\nconsole.error(process.versions[versionKey]);\n',
		],
		[
			"a read of process.versions by a key with an escape",
			"tools/verify/lib/safe-fs.ts",
			'console.error(process.versions["no\\x64e"]);\n',
		],
		[
			"a read of process by a computed key",
			"tools/verify/lib/safe-fs.ts",
			'const processKey = "versions";\nconsole.error(process[processKey].node);\n',
		],
		[
			"a read of process.versions whole by a string key",
			"tools/verify/lib/safe-fs.ts",
			'console.error(process["versions"]);\n',
		],
		[
			"a read of process.version by a string key",
			"tools/verify/lib/safe-fs.ts",
			"console.error(process['version']);\n",
		],
	] as const)("stops before the run on %s", async (_label, rel, added) => {
		const own = (file: string): string => readFileSync(path.join(ownRepo, file), "utf8");
		const repo = fixture({ entry: true, files: { [rel]: `${own(rel)}${added}` } });
		await expect(onNode(repo, "24.2.0")).rejects.toThrow(`: ${rel} [`);
		const asWritten = ENTRY.every(
			(file) =>
				readFileSync(at(repo, file), "utf8") === (file === rel ? `${own(rel)}${added}` : own(file)),
		);
		expect(asWritten).toBe(true);
	});

	// Each word lib/imports.ts reads a regular expression after, a label after break, and of in a for
	// head's own parentheses and as a name: versionReads reads the slash after it as the scanner does,
	// and finds the read beside the import the scanner finds, which the other reading hides in a
	// string or a regular expression.
	it.each([
		["default", `export default /'/; import("./x.js"); process?.versions?.node; '/';\n`],
		[
			"extends",
			`class Slash extends /'/.constructor {} import("./x.js"); process?.versions?.node; '/';\n`,
		],
		["debugger", `debugger\n/'/; import("./x.js"); process?.versions?.node; '/';\n`],
		["break", `for (;;) {\n\tbreak\n\t/'/; import("./x.js"); process?.versions?.node; '/';\n}\n`],
		[
			"continue",
			`for (;;) {\n\tcontinue\n\t/'/; import("./x.js"); process?.versions?.node; '/';\n}\n`,
		],
		[
			"a label after break",
			`outer: for (;;) {\n\tbreak outer\n\t/'/; import("./x.js"); process?.versions?.node; '/';\n}\n`,
		],
		[
			"of in a for head",
			`for (const x of /'/.source) { import("./x.js"); process?.versions?.node; } '/';\n`,
		],
		["of as a name", `let of = 2;\nof / import("./x.js") + process.versions.node / 1;\n`],
		[
			"a spread's typeof",
			`export const x = [...typeof /'/]; import("./x.js"); process?.versions?.node; '/';\n`,
		],
	] as const)("reads the slash after %s as lib/imports.ts does", (_word, text) => {
		const { spans, slashes } = versionReads(text);
		const loads = runtimeSpecifiers(text).map(({ value }) => value);
		expect([spans.length, slashes, loads]).toEqual([1, 0, ["./x.js"]]);
	});

	// A slash after a run of ! on the line of a }, ), ], ++ or --, from which a regular expression
	// could be read: lib/imports.ts refuses it, and versionReads counts it.
	it.each([
		["an object's }", "exports.v = {}! / process.versions.node / 1;\n"],
		["a class's }", "exports.v = class {}! / process.versions.node / 1;\n"],
		["a function's }", "exports.v = function () {}! / process.versions.node / 1;\n"],
		["a value's )", "exports.v = (b + 1)! / process.versions.node / 1;\n"],
		["a ], chained", "exports.v = xs[0]!! / process.versions.node / 1;\n"],
		[
			"a postfix ++, spaced",
			"var yield = 0;\nexports.v = yield++ ! /* c */ ! / process.versions.node / 1;\n",
		],
		["a postfix --", "var yield = 1;\nexports.v = yield--! / process.versions.node / 1;\n"],
	] as const)(
		"counts a slash after a run of ! on %s, which lib/imports.ts refuses",
		(_label, text) => {
			const refused = scanModule(text).unplaced.map(({ call, why }) => `${call} ${why}`);
			expect([versionReads(text).slashes, refused]).toEqual([1, ["/ unread"]]);
		},
	);

	// A slash after yield, await or void, alone or with a run of ! on their line: lib/imports.ts reads
	// it both ways, and versionReads counts it.
	it.each([
		["yield as a name", "var yield = 2;\nexports.v = yield"],
		["await as a name", "var await = 2;\nexports.v = await"],
		["void as a type", "exports.v = b as void"],
		["a run of ! on yield", "var yield = 2;\nexports.v = yield!!"],
		["a run of ! on await, spaced", "var await = 2;\nexports.v = await ! /* c */ !"],
	] as const)("counts a slash after %s, which lib/imports.ts reads both ways", (_label, value) => {
		const text = `${value} / require("./x.cjs") / process.versions.node;\n`;
		expect([versionReads(text).slashes, scanModule(text).open]).toEqual([1, true]);
	});

	it("reads a division after such a run from which no regular expression can be read, and a slash after a ! after a line break, as lib/imports.ts does", () => {
		const text =
			"exports.v = (b)! / 2;\nexports.u = {}! / 2;\nexports.w = {}\n!/x/.test(process.versions.node);\n";
		const { spans, slashes } = versionReads(text);
		expect([spans.length, slashes, scanModule(text).unplaced]).toEqual([1, 0, []]);
	});

	it("starts only on the Node .node-version names", () => {
		expect(readFileSync(path.join(ownRepo, ".node-version"), "utf8")).toBe(`${NODE_VERSION}\n`);
		expect(neutral([NODE_LINE])).toBe(true);
	});

	it.each(["24.2.0", "26.12.0", "26.13.2", "27.0.0"])(
		"refuses Node %s with one line, before its start check",
		async (node) => {
			const repo = fixture({ entry: true });
			expect(await onNode(repo, node)).toEqual({ code: 1, lines: [NODE_LINE], stderr: "" });
			rmSync(at(repo, "tools/verify/lib/bootstrap.ts"));
			expect(await onNode(repo, node)).toEqual({ code: 1, lines: [NODE_LINE], stderr: "" });
		},
	);

	it("starts on the Node it pins, and runs its start check there", async () => {
		const repo = fixture({ entry: true });
		const run = await onNode(repo, NODE_VERSION);
		expect([run.code, run.lines.length, run.stderr]).toEqual([0, 1, ""]);
		expect(run.lines[0]).toMatch(/^reserved check: /);
		rmSync(at(repo, "tools/verify/lib/bootstrap.ts"));
		expect(await onNode(repo, NODE_VERSION)).toEqual({ code: 1, lines: START_LINES, stderr: "" });
	});

	// With its pin left out, gate.ts reads no version; a read added to lib/allowed.ts, one of the
	// gate's helpers, sees the version onNode writes.
	it("starts on another Node once its pin is left out", async () => {
		const source = readFileSync(path.join(ownRepo, "tools", "verify", "gate.ts"), "utf8");
		const parts = source.split("process.versions.node === NODE_VERSION");
		expect(parts.length).toBe(2);
		const helper = "tools/verify/lib/allowed.ts";
		const files = {
			"tools/verify/gate.ts": parts.join("true"),
			[helper]: `${readFileSync(path.join(ownRepo, helper), "utf8")}console.error(process.versions.node);\n`,
		};
		const repo = fixture({ entry: true, files });
		const run = await onNode(repo, "24.2.0", { [helper]: 1 });
		expect([run.code, run.lines.length, run.stderr]).toEqual([0, 1, "24.2.0\n"]);
		expect(run.lines[0]).toMatch(/^reserved check: /);
		const putBack = Object.entries(files).every(
			([rel, text]) => readFileSync(at(repo, rel), "utf8") === text,
		);
		expect(putBack).toBe(true);
	});

	// onNode writes the version over each read in every copied file, not in gate.ts alone: a read
	// added to rust-source.ts, two imports below lib/gate.ts, sees it as the gate's pin does.
	it("starts on another Node its pin names, and a version read added to a helper sees that Node too", async () => {
		const own = (rel: string): string => readFileSync(path.join(ownRepo, rel), "utf8");
		const pinned = (version: string): string =>
			`export const NODE_VERSION = ${JSON.stringify(version)};`;
		const parts = own("tools/verify/gate.ts").split(pinned(NODE_VERSION));
		expect(parts.length).toBe(2);
		const helper = "tools/verify/lib/rust-source.ts";
		const files = {
			"tools/verify/gate.ts": parts.join(pinned("24.2.0")),
			[helper]: `${own(helper)}console.error(process.versions.node);\n`,
		};
		const repo = fixture({ entry: true, files });
		const run = await onNode(repo, "24.2.0", { "tools/verify/gate.ts": 1, [helper]: 1 });
		expect([run.code, run.lines.length, run.stderr]).toEqual([0, 1, "24.2.0\n"]);
		expect(run.lines[0]).toMatch(/^reserved check: /);
		const putBack = Object.entries(files).every(
			([rel, text]) => readFileSync(at(repo, rel), "utf8") === text,
		);
		expect(putBack).toBe(true);
	});

	// A read by a string or template key in brackets, any quote, is a read too, which onNode writes
	// the version over as it does a read by name.
	it.each([
		'process.versions["node"]',
		"process.versions['node']",
		"process.versions[`node`]",
		'process["versions"].node',
		"process['versions']['node']",
		"process?.[`versions`]?.[`node`]",
	])(
		"starts on another Node its pin names, and %s added to a helper sees that Node too",
		async (read) => {
			const own = (rel: string): string => readFileSync(path.join(ownRepo, rel), "utf8");
			const pinned = (version: string): string =>
				`export const NODE_VERSION = ${JSON.stringify(version)};`;
			const parts = own("tools/verify/gate.ts").split(pinned(NODE_VERSION));
			expect(parts.length).toBe(2);
			const helper = "tools/verify/lib/rust-source.ts";
			const files = {
				"tools/verify/gate.ts": parts.join(pinned("24.2.0")),
				[helper]: `${own(helper)}console.error(${read});\n`,
			};
			const repo = fixture({ entry: true, files });
			const run = await onNode(repo, "24.2.0", { "tools/verify/gate.ts": 1, [helper]: 1 });
			expect([run.code, run.lines.length, run.stderr]).toEqual([0, 1, "24.2.0\n"]);
			expect(run.lines[0]).toMatch(/^reserved check: /);
		},
	);
});

describe("gateCli in process", () => {
	it("passes --names and --root to the gate and exits by its result", async () => {
		const calls: GateOptions[] = [];
		const lines: string[] = [];
		const answer: GateResult = { ok: false, lines: ["x", STOP_LINE], listing: null, tracked: [] };
		const code = await gateCli(["--names", "--root", "elsewhere"], {
			root: ownRepo,
			print: (line) => lines.push(line),
			gate: async (options) => {
				calls.push(options);
				return answer;
			},
		});
		expect([code, lines]).toEqual([1, ["x", STOP_LINE]]);
		expect(calls).toEqual([{ root: path.resolve("elsewhere"), names: true }]);
	});

	// What a throwing gate carries (a member's text, the checkout's path) never reaches the lines.
	const thrown = `members = ["crates/[z-a]*"] in ${ownRepo}`;

	it("prints the content-free failure lines and exits 1 when the gate throws, naming nothing it threw", async () => {
		const rejecting = (): Promise<GateResult> => Promise.reject(new Error(thrown));
		const throwing = (): Promise<GateResult> => {
			throw new SyntaxError(thrown);
		};
		for (const gate of [rejecting, throwing]) {
			const lines: string[] = [];
			const code = await gateCli([], { root: ownRepo, print: (line) => lines.push(line), gate });
			expect([code, lines]).toEqual([1, [GATE_FAILED, START_STOP_LINE]]);
		}
	});

	it("mutation: from a copy of gate.ts without the catch, the throw escapes", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/gate.ts",
				from: "\t} catch {\n\t\tresult = null;\n\t}\n",
				to: "\t} finally {\n\t}\n",
			},
		]);
		const copy = (await import(at("tools/verify/gate.ts"))) as typeof import("../gate.ts");
		const deps = {
			root: ownRepo,
			print: () => undefined,
			gate: (): Promise<GateResult> => Promise.reject(new Error(thrown)),
		};
		await expect(gateCli([], deps)).resolves.toBe(1);
		await expect(copy.gateCli([], deps)).rejects.toThrow(thrown);
	});

	it("mutation: with names forced on, the counts-only assertion sees a path", async () => {
		// An .npmrc's refusal names no leftover, so only --names puts a path in the lines.
		const repo = fixture({ ignored: { "packages/a/.npmrc": "x\n" } });
		const lines: string[] = [];
		const forced = (options: GateOptions) =>
			runGate({
				...options,
				names: true,
				env: gitEnvOf(repo),
				allowedRoots: [root],
				allowedDocs: [doc],
			});
		const code = await gateCli([], {
			root: repo.dir,
			print: (line) => lines.push(line),
			gate: forced,
		});
		expect(code).toBe(1);
		expect(neutral(lines)).toBe(false);
		expect(neutral(lines.map((line) => line.replace(/: .*$/, "")))).toBe(true);
	});
});

// How sh and cmd.exe read the forms the script rules refuse or pass. pnpm runs a script with
// sh -c on Linux and macOS, and as cmd.exe /d /s /c <script> on Windows. Each case runs its own
// platform's half.
describe("how sh and cmd.exe read a script", () => {
	const onWindows = process.platform === "win32";
	// Node first on PATH, for the scripts' node.
	const env = {
		...process.env,
		PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
	};
	// A new folder holding `files`, removed after the case.
	const folders: string[] = [];
	afterEach(() => {
		for (const dir of folders.splice(0))
			rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	function folder(files: Readonly<Record<string, string>> = {}): string {
		const dir = mkdtempSync(path.join(tmpdir(), "draftyak-shell-"));
		folders.push(dir);
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
			writeFileSync(path.join(dir, name), text);
		}
		return dir;
	}
	// A module that writes `name` into the marker file when it runs.
	const marks = (name: string): string =>
		`import { writeFileSync } from "node:fs";\nwriteFileSync("marker", ${JSON.stringify(name)});\n`;
	const marker = (dir: string): string | null =>
		existsSync(path.join(dir, "marker")) ? readFileSync(path.join(dir, "marker"), "utf8") : null;
	const sh = (script: string, cwd: string, extra: NodeJS.ProcessEnv = {}) =>
		spawnSync("sh", ["-c", script], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
	// As pnpm starts it: the script after /c as it is, which /s reads, and cmd.exe's own lookup in its
	// folder, without the search setting a gated entry gives itself.
	const setting = "NoDefaultCurrentDirectoryInExePath".toUpperCase();
	const cmdEnv = Object.fromEntries(
		Object.entries(env).filter(([name]) => name.toUpperCase() !== setting),
	);
	const cmd = (script: string, cwd: string) =>
		spawnSync("cmd.exe", ["/d", "/s", "/c", script], {
			cwd,
			env: cmdEnv,
			encoding: "utf8",
			windowsHide: true,
			windowsVerbatimArguments: true,
		});

	it("sh runs what a $ names, which cmd.exe reads as text", () => {
		const dir = folder({ "gen/x.mjs": marks("gen") });
		if (onWindows) {
			expect(cmd("echo $F", dir).stdout.trim()).toBe("$F");
		} else {
			expect(sh("node $F", dir, { F: "./gen/x.mjs" }).status).toBe(0);
			expect(marker(dir)).toBe("gen");
		}
	});

	it("sh expands an unquoted glob, which cmd.exe passes on as text", () => {
		const dir = folder({ "gen/a.mjs": marks("glob") });
		if (onWindows) {
			expect(cmd("node gen/*.mjs", dir).status).not.toBe(0);
			expect(marker(dir)).toBe(null);
		} else {
			expect(sh("node gen/*.mjs", dir).status).toBe(0);
			expect(marker(dir)).toBe("glob");
		}
	});

	it("sh drops a backslash outside quotes, which cmd.exe keeps", () => {
		const dir = folder({ "x.mjs": marks("kept"), ".x.mjs": marks("dropped") });
		if (onWindows) {
			expect(cmd("node .\\x.mjs", dir).status).toBe(0);
			expect(marker(dir)).toBe("kept");
		} else {
			expect(sh("node .\\x.mjs", dir).status).toBe(0);
			expect(marker(dir)).toBe("dropped");
		}
	});

	it("both shells run the module a < names", () => {
		const dir = folder({ x: 'require("node:fs").writeFileSync("marker", "input");\n' });
		const run = onWindows ? cmd("node < x", dir) : sh("node < x", dir);
		expect(run.status).toBe(0);
		expect(marker(dir)).toBe("input");
	});

	it("cmd.exe reads U+180E before a leading quote as a blank, and sh keeps a carriage return in a word", () => {
		if (onWindows) {
			const dir = folder({ "zzevil.cmd": "@echo off\r\necho ran> marker\r\n" });
			cmd('\u180E"echo" "a & .\\zzevil"', dir);
			expect(marker(dir)?.trim()).toBe("ran");
		} else {
			// CommonJS: Node runs a file whose extension it doesn't know as that alone.
			const cjs = (name: string): string =>
				`require("node:fs").writeFileSync("marker", ${JSON.stringify(name)});\n`;
			const dir = folder({ "a.cjs": cjs("plain"), "a.cjs\r": cjs("return") });
			expect(sh("node a.cjs\r", dir).status).toBe(0);
			expect(marker(dir)).toBe("return");
		}
	});

	it("cmd.exe runs NAME of NAME=value and the command glued after a handle, and sh sets the variable", () => {
		if (onWindows) {
			const ran = (name: string): string => `@echo off\r\necho ${name}> marker\r\n`;
			const named = folder({ "NODE_OPTIONS.cmd": ran("named") });
			cmd("NODE_OPTIONS=x", named);
			expect(marker(named)?.trim()).toBe("named");
			const glued = folder({ "zzevil.cmd": ran("glued") });
			cmd("2>&1.\\zzevil", glued);
			expect(marker(glued)?.trim()).toBe("glued");
		} else {
			const dir = folder({ "p.cjs": 'require("node:fs").writeFileSync("marker", "preloaded");\n' });
			expect(sh("NODE_OPTIONS=--require=./p.cjs node -e 0", dir).status).toBe(0);
			expect(marker(dir)).toBe("preloaded");
		}
	});

	it("a wrapper reads its argument again, which the reader reads once", () => {
		if (onWindows) {
			const dir = folder({ "x.cmd": "@echo off\r\necho wrapped> marker\r\n" });
			cmd("cmd /c x", dir);
			expect(marker(dir)?.trim()).toBe("wrapped");
		} else {
			const quoted = folder({ "gen/x.mjs": marks("again") });
			expect(sh("sh -c 'node $F'", quoted, { F: "./gen/x.mjs" }).status).toBe(0);
			expect(marker(quoted)).toBe("again");
			const bare = folder({
				"a.cjs": 'require("x");\n',
				"gen/x.js": 'require("node:fs").writeFileSync("marker", "bare");\n',
			});
			expect(sh("env NODE_PATH=gen node a.cjs", bare).status).toBe(0);
			expect(marker(bare)).toBe("bare");
		}
	});

	// Linux and macOS never search the folder; the refusal holds there too, as a checkout moves
	// between platforms and CI runs Windows jobs.
	it("cmd.exe runs a command file from the folder before PATH", () => {
		if (onWindows) {
			const dir = folder({ "npm.bat": "@echo off\r\necho planted> marker\r\n" });
			cmd("npm --version", dir);
			expect(marker(dir)?.trim()).toBe("planted");
		} else {
			const dir = folder();
			writeFileSync(path.join(dir, "npm"), "#!/bin/sh\necho planted > marker\n", { mode: 0o755 });
			const absolute = (env.PATH ?? "").split(path.delimiter).filter((at) => path.isAbsolute(at));
			sh("npm --version", dir, { PATH: absolute.join(path.delimiter) });
			expect(marker(dir)).toBe(null);
		}
	});

	// The script token reader splits a word at = and a comma and skips one with a colon, while node
	// opens the whole word: on Windows a colon names a stream of a file, which no folder listing shows.
	it("node runs a file whose name holds =, a comma or a colon, a listed file's stream on Windows", () => {
		const ran = (name: string): string =>
			`require("node:fs").writeFileSync("marker", ${JSON.stringify(name)});\n`;
		const run = (script: string, cwd: string) => (onWindows ? cmd(script, cwd) : sh(script, cwd));
		for (const [file, name] of [
			["x=y.cjs", "equals"],
			["x,y.cjs", "comma"],
		] as const) {
			const dir = folder({ [file]: ran(name) });
			expect([file, run(`node ./${file}`, dir).status, marker(dir)]).toEqual([file, 0, name]);
		}
		const dir = folder({ x: "listed\n" });
		writeFileSync(path.join(dir, "x:y.cjs"), ran("colon"));
		expect(readdirSync(dir).toSorted()).toEqual(onWindows ? ["x"] : ["x", "x:y.cjs"]);
		expect([run("node ./x:y.cjs", dir).status, marker(dir)]).toEqual([0, "colon"]);
	});

	// A shim stands in for vitest and records the words it gets. cmd.exe ends a command at none of ;,
	// ( and ) inside a line, and quotes nothing with a single quote.
	it("cmd.exe reads ;, a parenthesis and a single quote as text, where sh ends a command or quotes a word", () => {
		const record =
			'require("node:fs").writeFileSync("marker", JSON.stringify(process.argv.slice(2)));\n';
		const scripts = [
			"vitest run ; node a.js --config evil.config.mjs",
			"vitest run (node a.js --config evil.config.mjs )",
			"node a.js 'x & vitest run --config evil.config.mjs '",
			"vitest run (node a.js --config evil.config.mjs",
			"vitest run ) node a.js --config evil.config.mjs",
		];
		const got = scripts.map((script) => {
			const dir = folder({ "a.js": "", "record.cjs": record });
			if (onWindows) {
				writeFileSync(path.join(dir, "vitest.cmd"), '@node "%~dp0record.cjs" %*\r\n');
				cmd(script, dir);
			} else {
				const shim = '#!/bin/sh\nnode ./record.cjs "$@"\n';
				writeFileSync(path.join(dir, "vitest"), shim, { mode: 0o755 });
				sh(script, dir, { PATH: `${dir}${path.delimiter}${env.PATH ?? ""}` });
			}
			return marker(dir);
		});
		const words = (...args: string[]): string => JSON.stringify(["run", ...args]);
		// sh runs vitest with run alone, refuses a parenthesis as a syntax error and gives node the
		// single-quoted text as one word.
		expect(got).toEqual(
			onWindows
				? [
						words(";", "node", "a.js", "--config", "evil.config.mjs"),
						words("(node", "a.js", "--config", "evil.config.mjs", ")"),
						words("--config", "evil.config.mjs", "'"),
						words("(node", "a.js", "--config", "evil.config.mjs"),
						words(")", "node", "a.js", "--config", "evil.config.mjs"),
					]
				: [words(), null, null, null, null],
		);
	});

	// A shim stands in for vitest and records the words it gets, and x.cmd records its own. cmd.exe
	// ends a redirection's target at a comma or = too, and gives the command the rest, or runs it as
	// the command when the redirection comes first; sh writes to the whole word.
	it("cmd.exe ends a redirection's target at a comma or = and gives the command the rest, or runs it", () => {
		const record =
			'require("node:fs").writeFileSync("marker", JSON.stringify(process.argv.slice(2)));\n';
		const scripts = [
			"vitest run >out,x",
			"vitest run >out=x",
			"vitest run > out,x",
			"vitest run 2>err,x",
			"vitest run >>out,x",
			">out,x vitest run",
			"vitest run >out.txt",
		];
		const got = scripts.map((script) => {
			const dir = folder({ "record.cjs": record });
			if (onWindows) {
				writeFileSync(path.join(dir, "vitest.cmd"), '@node "%~dp0record.cjs" %*\r\n');
				writeFileSync(path.join(dir, "x.cmd"), '@node "%~dp0record.cjs" x %*\r\n');
				cmd(script, dir);
			} else {
				const shim = '#!/bin/sh\nnode ./record.cjs "$@"\n';
				writeFileSync(path.join(dir, "vitest"), shim, { mode: 0o755 });
				sh(script, dir, { PATH: `${dir}${path.delimiter}${env.PATH ?? ""}` });
			}
			return marker(dir);
		});
		const words = (...args: string[]): string => JSON.stringify(args);
		expect(got).toEqual(
			onWindows
				? [
						words("run", ",x"),
						words("run", "=x"),
						words("run", ",x"),
						words("run", ",x"),
						words("run", ",x"),
						words("x", "vitest", "run"),
						words("run"),
					]
				: scripts.map(() => words("run")),
		);
	});

	it("neither shell expands a ! in a word", () => {
		const dir = folder();
		const run = onWindows ? cmd("echo !x", dir) : sh("echo !x", dir);
		expect(run.stdout.trim()).toBe("!x");
	});

	it("bash runs a process substitution's command", async (ctx) => {
		const dir = folder();
		const probe = spawnSync("bash", ["-c", "echo ok"], { cwd: dir, env, encoding: "utf8" });
		ctx.skip(probe.stdout?.trim() !== "ok", "no bash on PATH");
		const run = spawnSync("bash", ["-c", "node -e 0 >(touch marker)"], { cwd: dir, env });
		expect(run.status).toBe(0);
		// The substitution's command runs beside node, and may end after it.
		for (let wait = 0; wait < 50 && marker(dir) === null; wait++) {
			await new Promise((done) => setTimeout(done, 100));
		}
		expect(marker(dir)).toBe("");
	});
});
