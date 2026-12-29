import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { biomeNegations, RESERVED_TESTS } from "../../../reserved-tests.ts";
import { gitEnv } from "../../../spikes/kit/repo.ts";
import type { GitRunner } from "../lib/listing.ts";
import { type FsOps, nodeFs } from "../lib/safe-fs.ts";
import { resolvePnpm } from "../lib/tools.ts";

// The reserved words, built here so no test spells one: word() is the short word, word("-") and
// word("_") the two-part word with each separator.
export function word(separator?: "-" | "_"): string {
	return separator === undefined ? ["si", "wc"].join("") : ["dynamic", "agent"].join(separator);
}

const reservedText = new RegExp(
	[word(), `${["s0", "7"].join("")}[-_]`, ["dynamic", "agent"].join("[-_]")].join("|"),
	"gi",
);

// Text with each reserved word, and the reserved spike's number, replaced: what a test may compare
// and print.
export function scrub(text: string): string {
	return text.replace(reservedText, "<reserved>");
}

export type LinkType = "file" | "dir" | "junction";

export interface TempRepo {
	// The repository's real folder.
	readonly dir: string;
	// An empty folder beside the repository, for targets outside it; removed with it.
	readonly outside: string;
	git(...args: string[]): string;
	write(file: string, content: string | Uint8Array): void;
	// Stages everything git doesn't ignore and commits it; returns the commit.
	commit(message?: string): string;
	// Ignores the patterns through .git/info/exclude.
	ignore(...patterns: string[]): void;
	skipWorktree(file: string): void;
	// Marks a listed file executable, for the next commit: in the index, and on the file itself,
	// where git reads the mode on a file system that has modes.
	executable(file: string): void;
	// A link at `file` to `target` (below the repository, or absolute). Junctions point at the
	// absolute target; file and folder links at a relative one.
	link(file: string, target: string, type: LinkType): void;
	hardlink(file: string, existing: string): void;
	// An index entry of mode 120000 (a symlink) whose blob is `target`, whatever is on disk.
	indexLink(file: string, target: string): void;
	// An index entry of mode 160000 (a submodule) at `sha`.
	gitlink(file: string, sha: string): void;
	remove(): void;
}

export interface TempRepoOptions {
	// The repository folder's own name, or its path below the temp folder ("repo" by default).
	readonly name?: string;
}

const author = {
	GIT_AUTHOR_NAME: "Ada Lovelace",
	GIT_AUTHOR_EMAIL: "ada@example.com",
	GIT_COMMITTER_NAME: "Ada Lovelace",
	GIT_COMMITTER_EMAIL: "ada@example.com",
};

type GitRun = (args: readonly string[], input?: string, extra?: NodeJS.ProcessEnv) => string;

// Each repository's git, with its own config and environment, for the helpers below.
const runners = new WeakMap<TempRepo, GitRun>();

function runner(repo: TempRepo): GitRun {
	const run = runners.get(repo);
	if (!run) throw new Error("not a repository from tempRepo()");
	return run;
}

// Points the repository at `dir`'s own config to empty excludes and attributes files in `beside`.
// git reads its default global ones (git/ignore and git/attributes under XDG_CONFIG_HOME, or
// ~/.config) whatever GIT_CONFIG_GLOBAL names, so without this what a fixture lists would depend on
// the machine. The repository's own config reaches every git a test starts there, with any env.
export function ownIgnores(dir: string, beside: string): void {
	const quoted = (file: string): string =>
		`"${file.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
	const excludes = path.join(beside, "excludes");
	const attributes = path.join(beside, "attributes");
	writeFileSync(excludes, "");
	writeFileSync(attributes, "");
	appendFileSync(
		path.join(dir, ".git", "config"),
		`[core]\n\texcludesFile = ${quoted(excludes)}\n\tattributesFile = ${quoted(attributes)}\n`,
	);
}

// A folder holding git's default global excludes and attributes files as a machine may (every file
// ignored, every file's text attribute unset), with an empty global config, as env for git.
export function machineGit(base: string): NodeJS.ProcessEnv {
	const home = mkdtempSync(path.join(base, "machine-"));
	mkdirSync(path.join(home, "git"));
	writeFileSync(path.join(home, "git", "ignore"), "*\n");
	writeFileSync(path.join(home, "git", "attributes"), "* -text\n");
	writeFileSync(path.join(home, "gitconfig"), "");
	return {
		XDG_CONFIG_HOME: home,
		GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
	};
}

// A throwaway repository under the system temp folder. git sees only a config file of its own (no
// user or system config: signing, hooks, eol and fsmonitor stay off) and, through ownIgnores, no
// global excludes or attributes file; no repository variables inherited from a hook, and no
// background maintenance writing into .git while a test reads it.
export function tempRepo(options: TempRepoOptions = {}): TempRepo {
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-verify-")));
	const dir = path.join(root, options.name ?? "repo");
	const outside = path.join(root, "outside");
	const config = path.join(root, "gitconfig");
	mkdirSync(dir, { recursive: true });
	mkdirSync(outside);
	writeFileSync(
		config,
		"[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n[core]\n\tautocrlf = false\n",
	);
	const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
	const run = (args: readonly string[], input?: string, extra: NodeJS.ProcessEnv = {}): string => {
		const result = spawnSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: { ...env, ...extra },
			input,
			windowsHide: true,
		});
		if (result.status !== 0) {
			const reason = result.stderr || result.error?.message || `exit ${result.status}`;
			throw new Error(scrub(`git ${args.join(" ")}: ${reason}`));
		}
		return result.stdout.trim();
	};
	const at = (file: string): string => path.join(dir, file);
	const parent = (file: string): void => {
		mkdirSync(path.dirname(at(file)), { recursive: true });
	};
	run(["init", "-q", "-b", "main"]);
	ownIgnores(dir, root);
	const repo: TempRepo = {
		dir,
		outside,
		git: (...args) => run(args),
		write: (file, content) => {
			parent(file);
			writeFileSync(at(file), content);
		},
		commit: (message = "fixture") => {
			run(["add", "-A"]);
			run(["commit", "-q", "--allow-empty", "-m", message], undefined, author);
			return run(["rev-parse", "HEAD"]);
		},
		ignore: (...patterns) => {
			mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
			appendFileSync(
				path.join(dir, ".git", "info", "exclude"),
				patterns.map((p) => `${p}\n`).join(""),
			);
		},
		skipWorktree: (file) => {
			run(["update-index", "--skip-worktree", "--", file]);
		},
		executable: (file) => {
			chmodSync(at(file), 0o755);
			run(["update-index", "--chmod=+x", "--", file]);
		},
		link: (file, target, type) => {
			parent(file);
			const to = path.resolve(dir, target);
			symlinkSync(
				type === "junction" ? to : path.relative(path.dirname(at(file)), to),
				at(file),
				type,
			);
		},
		hardlink: (file, existing) => {
			parent(file);
			linkSync(at(existing), at(file));
		},
		indexLink: (file, target) => {
			const blob = run(["hash-object", "-w", "--stdin"], target);
			run(["update-index", "--add", "--cacheinfo", `120000,${blob},${file}`]);
		},
		gitlink: (file, sha) => {
			run(["update-index", "--add", "--cacheinfo", `160000,${sha},${file}`]);
		},
		remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
	};
	runners.set(repo, run);
	return repo;
}

// Puts `file` (below the repository, with / separators) in the index at stages 1 to 3 only, as an
// unresolved merge leaves it; the working tree is left as it is.
export function unmerged(repo: TempRepo, file: string): void {
	const run = runner(repo);
	const blobs = ["base\n", "ours\n", "theirs\n"].map((text) =>
		run(["hash-object", "-w", "--stdin"], text),
	);
	const none = "0".repeat(blobs[0]?.length ?? 40);
	const lines = [
		`0 ${none}\t${file}`,
		...blobs.map((blob, at) => `100644 ${blob} ${at + 1}\t${file}`),
	];
	run(["update-index", "--index-info"], `${lines.join("\n")}\n`);
}

// Makes `dir` (below the repository) a repository of its own with one commit: the outer one lists it
// as an untracked `dir/` and never looks into it.
export function nested(repo: TempRepo, dir: string): void {
	const run = runner(repo);
	const inner = path.join(repo.dir, dir);
	mkdirSync(inner, { recursive: true });
	writeFileSync(path.join(inner, "nested.txt"), "nested\n");
	run(["-C", inner, "init", "-q", "-b", "main"]);
	run(["-C", inner, "add", "-A"]);
	run(["-C", inner, "commit", "-q", "-m", "nested"], undefined, author);
}

// An existing folder's 8.3 alias on Windows, from cmd's %~s; null elsewhere, and on a volume that
// makes no short names. Windows callers fail on null rather than skip.
export function shortAlias(dir: string): string | null {
	if (process.platform !== "win32") return null;
	// The folder goes into cmd's command line as text: refuse one that could end its quotes or run
	// anything else there.
	if (/["&|^%\r\n]/.test(dir)) throw new Error("a folder cmd can't take as text");
	const result = spawnSync(
		process.env.ComSpec ?? "cmd.exe",
		["/d", "/s", "/c", `"for %I in ("${dir}") do @echo %~sI"`],
		{ encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true },
	);
	const alias = result.status === 0 ? result.stdout.trim() : "";
	return alias.includes("~") && alias.toLowerCase() !== dir.toLowerCase() ? alias : null;
}

// A program named for git in `folder`: on Windows a copy of hostname.exe, which exits 1 on git's
// arguments; elsewhere a script that leaves the marker `ran` and exits 1.
function plantGit(folder: string, ran: string): void {
	mkdirSync(folder, { recursive: true });
	if (process.platform === "win32") {
		const hostname = path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe");
		copyFileSync(hostname, path.join(folder, "git.exe"));
	} else {
		const script = `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`;
		writeFileSync(path.join(folder, "git"), script, { mode: 0o755 });
	}
}

// The commands a launcher's children start by name, which a dependency's bins could be named for in
// a node_modules/.bin.
export const PLANTED: readonly string[] = Object.freeze(["node", "git", "pnpm"]);

// A program for each of PLANTED in `folder`, which exits 1 when it runs: on Windows a copy of
// hostname.exe, which exits 1 on any argument and prints nothing to a pipe; elsewhere a script that
// prints "planted". Each real command exits 0 on --version, or isn't found by that name.
export function plantTools(folder: string): void {
	mkdirSync(folder, { recursive: true });
	const hostname = path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe");
	for (const name of PLANTED) {
		if (process.platform === "win32") copyFileSync(hostname, path.join(folder, `${name}.exe`));
		else
			writeFileSync(path.join(folder, name), "#!/bin/sh\necho planted\nexit 1\n", { mode: 0o755 });
	}
}

// This process's environment without the flag, pnpm's npm_execpath or PATH in any spelling, then
// with `folder` first on PATH, as pnpm puts a node_modules/.bin first on a script's PATH: pnpm is
// then looked up on PATH too.
export function plantedPath(folder: string): NodeJS.ProcessEnv {
	const given = process.env.PATH ?? process.env.Path ?? "";
	const dropped = ["PATH", "NPM_EXECPATH", RESERVED_TESTS];
	const kept = Object.entries(process.env).filter(
		([name]) => !dropped.includes(name.toUpperCase()),
	);
	return { ...Object.fromEntries(kept), PATH: [folder, given].join(path.delimiter) };
}

// The names among PLANTED whose program in `folder` (plantTools) a child with `env` would run: each
// started by name from `cwd` as Node's spawn looks it up on the env's PATH, and pnpm also as
// resolvePnpm finds it there.
export function reachedIn(folder: string, env: NodeJS.ProcessEnv, cwd: string): string[] {
	const fold = (at: string): string => (process.platform === "win32" ? at.toLowerCase() : at);
	const within = (file: string | undefined): boolean =>
		file !== undefined && fold(path.resolve(file)).startsWith(fold(path.join(folder, path.sep)));
	return PLANTED.filter((name) => {
		const started = spawnSync(name, ["--version"], {
			cwd,
			env,
			encoding: "utf8",
			windowsHide: true,
		});
		const said = process.platform === "win32" || `${started.stdout ?? ""}`.includes("planted");
		if (started.status === 1 && said) return true;
		if (name !== "pnpm") return false;
		try {
			const pnpm = resolvePnpm(env);
			return within(pnpm.command) || within(pnpm.args[0]);
		} catch {
			return false;
		}
	});
}

// An absolute PATH entry, and the marker the program planted for git where it leads leaves beside
// the checkout when it runs (elsewhere than Windows).
export interface PlantedEntry {
	readonly entry: string;
	readonly ran: string;
}

// A label, and what plants a program for git and gives the entry that leads to it.
export type EntryCase = readonly [string, (repo: TempRepo) => PlantedEntry];

// A folder by its drive's administrative share (\\localhost\C$\...), where this host serves it.
function shareOf(dir: string): string | null {
	if (process.platform !== "win32" || !/^[A-Za-z]:\\/.test(dir)) return null;
	const unc = `\\\\localhost\\${dir.charAt(0)}$\\${dir.slice(3)}`;
	return existsSync(unc) ? unc : null;
}

// On Windows, a folder below the root with a trailing dot or space after the root's name, its
// parent's or its own, in each spelling. Windows' PATH search drops a single trailing dot from a
// name, which Node's paths keep, while a trailing space or a second dot stays in the name: the
// space rows are controls, which Windows doesn't follow into the checkout.
export function trailingEntries(): readonly EntryCase[] {
	const spellings: readonly (readonly [string, (at: string) => string])[] = [
		["with backslashes", (at) => at],
		["with forward slashes", (at) => at.replaceAll("\\", "/")],
		["in lower case", (at) => at.toLowerCase()],
		["in quotes", (at) => `"${at}"`],
	];
	const names: readonly (readonly [string, (repo: TempRepo, mark: string) => string])[] = [
		["the root's name", (repo, mark) => `${repo.dir}${mark}\\sub`],
		[
			"the root's parent's name",
			(repo, mark) => `${path.dirname(repo.dir)}${mark}\\${path.basename(repo.dir)}\\sub`,
		],
		["the folder's own name", (repo, mark) => `${repo.dir}\\sub${mark}`],
	];
	const marks: readonly (readonly [string, string])[] = [
		["dot", "."],
		["space", " "],
	];
	return marks.flatMap(([mark, char]) =>
		names.flatMap(([name, spell]) =>
			spellings.map(
				([how, respell]): EntryCase => [
					`a folder below the root with a trailing ${mark} after ${name}, ${how}`,
					(repo) => {
						const ran = path.join(repo.outside, "ran");
						plantGit(path.join(repo.dir, "sub"), ran);
						return { entry: respell(spell(repo, char)), ran };
					},
				],
			),
		),
	);
}

// On Windows, entries through a name ending in a dot where a real folder of that name, made through
// \\?\ (which keeps the dot), sits beside the root or above it, so Node's paths place them there:
// the root's twin holding an empty sub, by its own path and through the drive's administrative
// share where the host serves it; the root's twin itself, also in quotes; and its parent's twin
// holding a copy of the root's folder. Windows' PATH search drops the dot and reaches the checkout.
// The parent's twin needs a checkout made with the name "outer/repo", so that every twin sits in its
// temp folder and goes with it. None elsewhere.
export function twinEntries(): readonly EntryCase[] {
	if (process.platform !== "win32") return [];
	const made = (at: string): string => {
		mkdirSync(`\\\\?\\${at}`);
		return at;
	};
	const planted = (repo: TempRepo, folder: string, entry: string): PlantedEntry => {
		const ran = path.join(repo.outside, "ran");
		plantGit(folder, ran);
		return { entry, ran };
	};
	const twin = (repo: TempRepo): string => made(`${repo.dir}.`);
	const twinSub = (repo: TempRepo): string => made(path.join(twin(repo), "sub"));
	const parentTwin = (repo: TempRepo): string => {
		const parent = path.dirname(repo.dir);
		if (path.dirname(parent) !== path.dirname(repo.outside)) {
			throw new Error('the twin cases need a checkout made with the name "outer/repo"');
		}
		return made(path.join(made(`${parent}.`), path.basename(repo.dir)));
	};
	const shared = (repo: TempRepo): PlantedEntry => {
		const unc = shareOf(twinSub(repo));
		if (unc === null) throw new Error("the drive's administrative share doesn't reach the twin");
		return planted(repo, path.join(repo.dir, "sub"), unc);
	};
	const served = shareOf(realpathSync.native(tmpdir())) !== null;
	return [
		["the root's twin's sub", (repo) => planted(repo, path.join(repo.dir, "sub"), twinSub(repo))],
		...(served
			? [["the root's twin's sub through the drive's administrative share", shared] as const]
			: []),
		["the root's twin", (repo) => planted(repo, repo.dir, twin(repo))],
		["the root's twin in quotes", (repo) => planted(repo, repo.dir, `"${twin(repo)}"`)],
		[
			"a copy of the root in its parent's twin",
			(repo) => planted(repo, repo.dir, parentTwin(repo)),
		],
	];
}

// Absolute PATH entries that lead into a checkout: the root; a folder below it, as this host may
// spell it (on Windows with forward slashes, in lower case, in quotes, with a trailing separator, by
// the root's 8.3 alias, through the drive's administrative share where the host serves it, by the
// root's stream name, or with a trailing dot or space after a name; elsewhere with doubled and
// trailing separators, or as a climb out of it by name through a link inside it); the root's and a
// package's node_modules/.bin, which pnpm puts first on a script's PATH; a folder below the root
// through a link outside it; and a link below the root to a folder outside it.
export function checkoutEntries(): readonly EntryCase[] {
	const windows = process.platform === "win32";
	const type = windows ? "junction" : "dir";
	const planted = (repo: TempRepo, folder: string, entry: string): PlantedEntry => {
		const ran = path.join(repo.outside, "ran");
		plantGit(folder, ran);
		return { entry, ran };
	};
	const sub = (repo: TempRepo): string => path.join(repo.dir, "sub");
	const spelled =
		(spell: (folder: string) => string) =>
		(repo: TempRepo): PlantedEntry =>
			planted(repo, sub(repo), spell(sub(repo)));
	const bin =
		(...parts: string[]) =>
		(repo: TempRepo): PlantedEntry => {
			const folder = path.join(repo.dir, ...parts, "node_modules", ".bin");
			return planted(repo, folder, folder);
		};
	const linkedIn = (repo: TempRepo): PlantedEntry => {
		const link = path.join(repo.outside, "to-sub");
		const result = planted(repo, sub(repo), link);
		symlinkSync(sub(repo), link, type);
		return result;
	};
	const linkedOut = (repo: TempRepo): PlantedEntry => {
		const outer = path.join(repo.outside, "bin");
		const result = planted(repo, outer, path.join(repo.dir, "out"));
		symlinkSync(outer, result.entry, type);
		return result;
	};
	// Two .. after a link to a folder two below the root: Node's paths drop a name for each and place
	// the entry above the root, while the child's search follows the link first and lands on the root.
	const climbing = (repo: TempRepo): PlantedEntry => {
		const deep = path.join(repo.dir, "a", "b");
		mkdirSync(deep, { recursive: true });
		symlinkSync(deep, path.join(repo.dir, "deep"), type);
		return planted(repo, repo.dir, [repo.dir, "deep", "..", ".."].join("/"));
	};
	const aliased = (repo: TempRepo): PlantedEntry => {
		const alias = shortAlias(repo.dir);
		if (alias === null) throw new Error("the checkout's folder has no 8.3 alias");
		return planted(repo, sub(repo), path.join(alias, "sub"));
	};
	const shared = (repo: TempRepo): PlantedEntry => {
		const result = planted(repo, sub(repo), "");
		const unc = shareOf(sub(repo));
		if (unc === null)
			throw new Error("the drive's administrative share doesn't reach the checkout");
		return { ...result, entry: unc };
	};
	const served = shareOf(realpathSync.native(tmpdir())) !== null;
	const host: readonly EntryCase[] = windows
		? [
				["a folder below the root with forward slashes", spelled((at) => at.replaceAll("\\", "/"))],
				["a folder below the root in lower case", spelled((at) => at.toLowerCase())],
				["a folder below the root in quotes", spelled((at) => `"${at}"`)],
				["a folder below the root with a trailing separator", spelled((at) => `${at}\\`)],
				["a folder below the root by the root's 8.3 alias", aliased],
				...(served
					? [["a folder below the root through the drive's administrative share", shared] as const]
					: []),
				[
					"a folder below the root by the root's stream name",
					(repo) => planted(repo, sub(repo), `${repo.dir}::$INDEX_ALLOCATION\\sub`),
				],
				...trailingEntries(),
			]
		: [
				[
					"a folder below the root with doubled and trailing separators",
					spelled((at) => `${path.dirname(at)}//sub/`),
				],
				["an entry climbing out of the checkout through a link inside it", climbing],
			];
	return [
		["the root", (repo) => planted(repo, repo.dir, repo.dir)],
		["a folder below the root", spelled((at) => at)],
		["the root's node_modules/.bin", bin()],
		["a package's node_modules/.bin", bin("packages", "a")],
		["a folder below the root through a link outside it", linkedIn],
		["a link below the root to a folder outside it", linkedOut],
		...host,
	];
}

export interface SpawnSpy {
	// Every child asked for, in order.
	readonly calls: readonly { command: string; args: readonly string[] }[];
	readonly git: GitRunner;
	run(invocation: { command: string; args: readonly string[] }): Promise<number>;
}

// Records every child it is asked to start and starts none. Each call gets `answer`'s result: exit 0
// and no output unless it says otherwise.
export function spawnSpy(
	answer: (command: string, args: readonly string[]) => { code: number; stdout: string } = () => ({
		code: 0,
		stdout: "",
	}),
): SpawnSpy {
	const calls: { command: string; args: readonly string[] }[] = [];
	const ask = (command: string, args: readonly string[]): { code: number; stdout: string } => {
		calls.push({ command, args: [...args] });
		return answer(command, args);
	};
	return {
		calls,
		git: (args) => Promise.resolve(ask("git", args)),
		run: (invocation) => Promise.resolve(ask(invocation.command, invocation.args).code),
	};
}

// A tool as pnpm installs it below `root`: its package and its platform package each in a folder of
// its own in node_modules/.pnpm, at `versions` (the tool's own by default), with the root's
// node_modules/<name> and the platform package's place beside the tool's package linked to them
// (junctions on Windows). `write` makes the binary at the path it is given, which it returns.
export function installTool(
	root: string,
	tool: {
		readonly name: string;
		readonly version: string;
		readonly platform: string;
		readonly binary: string;
	},
	write: (file: string) => void,
	versions: { readonly own?: string; readonly platform?: string } = {},
): string {
	const base = (name: string, version: string): string =>
		path.join(
			root,
			"node_modules",
			".pnpm",
			`${name.replace("/", "+")}@${version}`,
			"node_modules",
		);
	const folder = (name: string, version: string): string =>
		path.join(base(name, version), ...name.split("/"));
	const own = versions.own ?? tool.version;
	const native = folder(tool.platform, versions.platform ?? tool.version);
	const manifest = (dir: string, name: string, version: string): void => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name, version })}\n`);
	};
	manifest(folder(tool.name, own), tool.name, own);
	manifest(native, tool.platform, versions.platform ?? tool.version);
	const file = path.join(native, ...tool.binary.split("/"));
	mkdirSync(path.dirname(file), { recursive: true });
	write(file);
	const link = (target: string, at: string): void => {
		mkdirSync(path.dirname(at), { recursive: true });
		symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
	};
	link(folder(tool.name, own), path.join(root, "node_modules", ...tool.name.split("/")));
	link(native, path.join(base(tool.name, own), ...tool.platform.split("/")));
	return file;
}

// Whether this host makes links of `type`: junctions always; file and folder symlinks on Windows
// only with Developer Mode or elevation.
export function canLink(type: LinkType): boolean {
	const dir = mkdtempSync(path.join(tmpdir(), "draftyak-link-"));
	try {
		writeFileSync(path.join(dir, "target"), "");
		symlinkSync(type === "file" ? "target" : dir, path.join(dir, "link"), type);
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export interface ReaderSpy {
	readonly fs: FsOps;
	// Every open and every listing, as a path below the root ("" for the root itself; outside it,
	// the whole path), scrubbed.
	readonly opens: string[];
	readonly readdirs: string[];
	// The opens `forbidden` refused; each threw.
	readonly refused: string[];
}

// Wraps `inner`, recording each open and readdir. An open of a path `forbidden` names (a link's
// target, an ignored file, an allowed-root path) is recorded as refused and throws.
export function readerSpy(
	root: string,
	forbidden: (rel: string) => boolean = () => false,
	inner: FsOps = nodeFs,
): ReaderSpy {
	const real = realpathSync.native(root);
	const below = (file: string): string => {
		const rel = path.relative(real, file);
		const outside = path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`);
		return (outside ? file : rel).split(path.sep).join("/");
	};
	const opens: string[] = [];
	const readdirs: string[] = [];
	const refused: string[] = [];
	return {
		opens,
		readdirs,
		refused,
		fs: {
			...inner,
			open: (file, flags) => {
				const rel = below(file);
				opens.push(scrub(rel));
				if (forbidden(rel)) {
					refused.push(scrub(rel));
					throw Object.assign(new Error("the reader spy refused this open"), { code: "EACCES" });
				}
				return inner.open(file, flags);
			},
			readdir: (dir) => {
				readdirs.push(scrub(below(dir)));
				return inner.readdir(dir);
			},
		},
	};
}

// The environment tempRepo() runs `repo`'s git with: its own config file and no repository
// variables inherited from a hook.
export function gitEnvOf(repo: TempRepo): NodeJS.ProcessEnv {
	const config = path.join(path.dirname(repo.dir), "gitconfig");
	return { ...gitEnv(), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
}

// Real git on `repo`, for a spawn spy to answer with: exit code and output, error output dropped.
export function realGit(
	repo: TempRepo,
	env: NodeJS.ProcessEnv = gitEnvOf(repo),
): (command: string, args: readonly string[]) => { code: number; stdout: string } {
	return (_command, args) => {
		const result = spawnSync("git", [...args], {
			cwd: repo.dir,
			encoding: "utf8",
			env,
			windowsHide: true,
		});
		return { code: result.status ?? 1, stdout: result.stdout ?? "" };
	};
}

// The repository this file belongs to.
export const ownRepo: string = path.resolve(import.meta.dirname, "..", "..", "..");

// Its workspace file, with LF line ends: the approved form that the gate and the pre-install check
// hold every checkout's workspace file to.
export const ownWorkspace: string = readFileSync(
	path.join(ownRepo, "pnpm-workspace.yaml"),
	"utf8",
).replaceAll("\r\n", "\n");

// Its root manifest's packageManager: the approved pnpm pin, which the root manifest of every
// checkout the gate or the pre-install check runs on holds.
export const ownPackageManager: string = (
	JSON.parse(readFileSync(path.join(ownRepo, "package.json"), "utf8")) as {
		readonly packageManager: string;
	}
).packageManager;

// A root biome.json whose files.includes leaves out the reserved spellings, as the repository's own
// does.
export const fixtureBiome: string = `${JSON.stringify({ files: { includes: ["**", ...biomeNegations] } })}\n`;

// A root vitest.shared.ts: the shared factory a package's runner config takes, as the repository's
// own packages' configs do.
export const fixtureFactory: string =
	"export const vitestConfig = () => ({ test: { fsModuleCache: false } });\n";

// A package's runner config that takes the shared factory by its import and keeps the factory's
// config whole, with `config` beside its test settings and `test` among them. `form` is the code
// before the default export, or a function that makes the module's code around the config's value.
export const keepsFactory = (
	test: string,
	config = "",
	form: string | ((value: string) => string) = "",
): string => {
	const value = `{ ...base, ${config}test: { ...base.test, ${test} } }`;
	const code = typeof form === "string" ? `${form}export default ${value};\n` : form(value);
	return `import { vitestConfig } from "../../vitest.shared.ts";\nconst base = vitestConfig();\n${code}`;
};

// Copies this repository's own files (below its root, with / separators) into `repo` as they are.
export function copyOwn(repo: TempRepo, rels: readonly string[]): void {
	for (const rel of rels) repo.write(rel, readFileSync(path.join(ownRepo, rel)));
}

export interface LibraryChange {
	// One of the copied files, below the repository root with / separators.
	readonly file: string;
	// Text the file holds exactly once, and what replaces it.
	readonly from: string;
	readonly to: string;
}

// A copy of the gate's library in a new folder below `base`, in the repository's layout:
// reserved-tests.ts, tools/verify/gate.ts, preinstall.ts and reserved-tripwire.ts, and every .ts
// file of tools/verify/lib but its *.test.ts files, with a package.json that sets "type": "module".
// Each change is made once; one whose `from` isn't in its file exactly once throws, naming the file,
// before anything is written. Returns the file URL of a copied file, for import(). A case imports
// every module it uses from the copy: private fields don't cross module copies.
export function mutatedLibrary(
	base: string,
	changes: readonly LibraryChange[],
): (rel: string) => string {
	const lib = readdirSync(path.join(ownRepo, "tools", "verify", "lib"))
		.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
		.map((name) => `tools/verify/lib/${name}`);
	const files = [
		"reserved-tests.ts",
		"tools/verify/gate.ts",
		"tools/verify/preinstall.ts",
		"tools/verify/reserved-tripwire.ts",
		...lib,
	];
	const texts = new Map(files.map((rel) => [rel, readFileSync(path.join(ownRepo, rel), "utf8")]));
	for (const { file, from, to } of changes) {
		const parts = texts.get(file)?.split(from) ?? [];
		if (parts.length !== 2) throw new Error(`${file} must hold the changed text exactly once`);
		texts.set(file, parts.join(to));
	}
	// A default run refuses to load a module whose path holds a reserved word, which mkdtemp's random
	// letters can spell by chance; a UUID's digits can't.
	const dir = path.join(base, randomUUID());
	mkdirSync(dir);
	writeFileSync(path.join(dir, "package.json"), '{ "type": "module" }\n');
	for (const [rel, text] of texts) {
		const at = path.join(dir, ...rel.split("/"));
		mkdirSync(path.dirname(at), { recursive: true });
		writeFileSync(at, text);
	}
	return (rel) => pathToFileURL(path.join(dir, ...rel.split("/"))).href;
}

// The text of lib/imports.ts that compares two readings of a module, or of a runner config, and the
// text that compares them without one field of their results.
export const COMPARISON = "JSON.stringify(a) === JSON.stringify(b)";
export const comparisonWithout = (field: string): string =>
	`((drop) => JSON.stringify(a, drop) === JSON.stringify(b, drop))((key, value) => (key === "${field}" ? undefined : value))`;
