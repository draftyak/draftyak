import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { windowsChildEnv, withoutReservedTests } from "../../../reserved-tests.ts";
import {
	absolutePathOnly,
	checkStart,
	GIT_REPO_VARS,
	gitChildEnv,
	HELPERS,
	placed,
	realRoot,
	START_RULES,
	START_STOP_LINE,
	type StartOps,
	type StartProblem,
	type StartRule,
	startLines,
} from "../lib/bootstrap.ts";
import { nodeFs } from "../lib/safe-fs.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import {
	canLink,
	checkoutEntries,
	type EntryCase,
	gitEnvOf,
	mutatedLibrary,
	ownRepo,
	scrub,
	shortAlias,
	type TempRepo,
	type TempRepoOptions,
	tempRepo,
	trailingEntries,
	twinEntries,
	unmerged,
} from "./temp-repo.ts";

// The start check on synthetic checkouts: the helpers are empty files, since the check never reads
// one. Compared paths are scrubbed.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

const windows = process.platform === "win32";
const symlinks = canLink("file") && canLink("dir");
const NO_SYMLINKS =
	"file and folder symlinks need Developer Mode or elevation on this Windows host";
const ENTRY = "tools/verify/gate.ts";
const HELPER = "tools/verify/lib/listing.ts";
const SEARCH_SETTING = "NoDefaultCurrentDirectoryInExePath";

function fixture(options: TempRepoOptions = {}): TempRepo {
	const repo = tempRepo(options);
	repos.push(repo);
	for (const rel of [ENTRY, "tools/verify/lib/bootstrap.ts", ...HELPERS.gate]) {
		repo.write(rel, `// ${rel}\n`);
	}
	repo.commit();
	return repo;
}

const at = (repo: TempRepo, rel: string): string => path.join(repo.dir, ...rel.split("/"));

function check(
	repo: TempRepo,
	options: { startedAs?: string; ops?: StartOps; rules?: readonly StartRule[] } = {},
): StartProblem[] {
	const problems = checkStart(repo.dir, options.startedAs ?? at(repo, ENTRY), HELPERS.gate, {
		env: gitEnvOf(repo),
		...(options.ops === undefined ? {} : { ops: options.ops }),
		...(options.rules === undefined ? {} : { rules: options.rules }),
	});
	return problems.map(({ rel, kind }) => ({ rel: scrub(rel), kind }));
}

// The repository's git environment with PATH an empty folder: there is no git to start.
function noGit(repo: TempRepo): NodeJS.ProcessEnv {
	const bin = path.join(repo.outside, "bin");
	mkdirSync(bin, { recursive: true });
	const kept = Object.entries(gitEnvOf(repo)).filter(([name]) => name.toUpperCase() !== "PATH");
	return { ...Object.fromEntries(kept), PATH: bin };
}

// The repository's git environment with `entry` first on its one PATH.
function firstOnPath(repo: TempRepo, entry: string): NodeJS.ProcessEnv {
	const env = gitEnvOf(repo);
	const named = Object.keys(env).filter((name) => name.toUpperCase() === "PATH");
	const rest = Object.entries(env).filter(([name]) => !named.includes(name));
	const given = env[named[0] ?? "PATH"] ?? "";
	return { ...Object.fromEntries(rest), PATH: `${entry}${path.delimiter}${given}` };
}

const gitLine = (code: number): string =>
	`reserved tripwire: git exited ${code} while it listed the start files; nothing was loaded`;

const without = (rule: StartRule): StartRule[] => START_RULES.filter((item) => item !== rule);
const same = (a: string, b: string): boolean =>
	nodeFs.realpath(a).toLowerCase() === b.toLowerCase();

describe("checkStart", () => {
	// Two rules each catch a junction (the listing flag, realpath) and an 8.3 alias (realpath, the
	// listing), so these cases pass with one removed: the mutation cases below remove one at a time.
	it("passes an inert checkout of real folders and listed, regular helpers", () => {
		expect(check(fixture())).toEqual([]);
	});

	it("refuses a helper replaced by a junction", () => {
		const repo = fixture();
		rmSync(at(repo, HELPER));
		repo.link(HELPER, repo.outside, "junction");
		expect(check(repo)).toEqual([{ rel: HELPER, kind: "link" }]);
	});

	it("refuses a helper replaced by a file symlink", (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture();
		rmSync(at(repo, HELPER));
		writeFileSync(path.join(repo.outside, "listing.ts"), "");
		repo.link(HELPER, path.join(repo.outside, "listing.ts"), "file");
		expect(check(repo)).toEqual([{ rel: HELPER, kind: "link" }]);
	});

	it("refuses a helper folder replaced by a junction once, at the folder", () => {
		const repo = fixture();
		rmSync(at(repo, "tools/verify/lib"), { recursive: true });
		repo.link("tools/verify/lib", repo.outside, "junction");
		expect(check(repo)).toEqual([{ rel: "tools/verify/lib", kind: "link" }]);
	});

	it("refuses a helper folder replaced by a folder symlink", (ctx) => {
		ctx.skip(!symlinks, NO_SYMLINKS);
		const repo = fixture();
		rmSync(at(repo, "tools/verify/lib"), { recursive: true });
		repo.link("tools/verify/lib", repo.outside, "dir");
		expect(check(repo)).toEqual([{ rel: "tools/verify/lib", kind: "link" }]);
	});

	it("refuses an entry started through a junction inside the checkout", () => {
		const repo = fixture();
		repo.link("tools/via", at(repo, "tools/verify"), "junction");
		const startedAs = path.join(repo.dir, "tools", "via", "gate.ts");
		expect(check(repo, { startedAs })).toEqual([{ rel: "tools/via", kind: "link" }]);
	});

	it("accepts an entry started through a junction above the checkout, as Checkout does", () => {
		const repo = fixture();
		const via = path.join(path.dirname(repo.dir), "via");
		symlinkSync(repo.dir, via, "junction");
		expect(check(repo, { startedAs: path.join(via, "tools", "verify", "gate.ts") })).toEqual([]);
		expect(same(realRoot(path.join(via, "tools", "verify"), 2), repo.dir)).toBe(true);
	});

	it("refuses an entry started through a real 8.3 alias of a folder inside the checkout", (ctx) => {
		ctx.skip(!windows, "8.3 aliases exist only on Windows");
		const repo = fixture();
		repo.write("tools/longfoldername/gate.ts", "");
		repo.commit();
		const alias = shortAlias(at(repo, "tools/longfoldername"));
		// The temp folder's volume must make short names: a null here fails the test, never skips it.
		expect(alias).not.toBe(null);
		const startedAs = path.join(alias ?? "", "gate.ts");
		const problems = check(repo, { startedAs });
		expect(problems.length).toBe(1);
		expect(problems[0]?.rel.toLowerCase().startsWith("tools/")).toBe(true);
		expect(problems[0]?.rel.includes("~")).toBe(true);
		expect(["redirect", "unreadable"]).toContain(problems[0]?.kind);
	});

	it("accepts an entry started in another case where the platform ignores case", (ctx) => {
		ctx.skip(!windows, "only Windows checkouts here ignore case");
		const repo = fixture();
		expect(check(repo, { startedAs: at(repo, ENTRY).toUpperCase() })).toEqual([]);
	});

	it("refuses an entry that lies outside the checkout", () => {
		const repo = fixture();
		const elsewhere = path.join(repo.outside, "gate.ts");
		writeFileSync(elsewhere, "");
		expect(check(repo, { startedAs: elsewhere })).toEqual([
			{ rel: "../outside/gate.ts", kind: "redirect" },
		]);
	});

	it("refuses an unlisted helper, a missing one, a hard-linked one and a folder in a file's place", () => {
		const repo = fixture();
		repo.git("rm", "-q", "--cached", "--", HELPER);
		repo.ignore(HELPER);
		expect(check(repo)).toEqual([{ rel: HELPER, kind: "unlisted" }]);
		const missing = fixture();
		rmSync(at(missing, HELPER));
		expect(check(missing)).toEqual([{ rel: HELPER, kind: "missing" }]);
		const linked = fixture();
		linked.hardlink("tools/verify/lib/copy.ts", HELPER);
		expect(check(linked)).toEqual([{ rel: HELPER, kind: "hardlink" }]);
		const folder = fixture();
		rmSync(at(folder, HELPER));
		folder.write(`${HELPER}/inner.ts`, "");
		expect(check(folder)).toEqual([{ rel: HELPER, kind: "dir" }]);
	});

	// A caller's variable that would make git list another index or repository, where no start file
	// is listed. The checkout ignores every file, so only its own index lists the start files.
	function callers(repo: TempRepo): readonly (readonly [string, NodeJS.ProcessEnv])[] {
		repo.ignore("*");
		const other = tempRepo();
		repos.push(other);
		other.write("other.txt", "other\n");
		other.commit();
		other.ignore("*");
		return [
			["GIT_INDEX_FILE", { GIT_INDEX_FILE: path.join(repo.outside, "index") }],
			["GIT_DIR", { GIT_DIR: path.join(other.dir, ".git") }],
		];
	}

	it("runs git without the caller's repository variables, which would list another index or repository", () => {
		const repo = fixture();
		for (const [name, vars] of callers(repo)) {
			const env = { ...gitEnvOf(repo), ...vars };
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env });
			expect([name, problems]).toEqual([name, []]);
		}
	});

	it("lists no start file once its git gets the caller's repository variables", async () => {
		const repo = fixture();
		const copied = mutatedLibrary(repo.outside, [
			{ file: "tools/verify/lib/bootstrap.ts", from: "env: gitChildEnv(env),", to: "env," },
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		for (const [name, vars] of callers(repo)) {
			const env = { ...gitEnvOf(repo), ...vars };
			const problems = copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env });
			expect([
				name,
				problems.length > 0,
				problems.every(({ kind }) => kind === "unlisted"),
			]).toEqual([name, true, true]);
		}
	});

	// git runs core.fsmonitor's hook whenever it reads the index, and a checkout's own config may set
	// it. This hook leaves a file beside the checkout.
	function fsmonitorHook(repo: TempRepo): string {
		const ran = path.join(repo.outside, "fsmonitor-ran");
		const target = ran.split(path.sep).join("/");
		repo.git("config", "core.fsmonitor", `echo ran >> '${target}'; false`);
		return ran;
	}

	it("lists the start files without running the checkout's fsmonitor hook", () => {
		const repo = fixture();
		const ran = fsmonitorHook(repo);
		expect(check(repo)).toEqual([]);
		expect(existsSync(ran)).toBe(false);
	});

	it("runs that hook once the start check's git keeps the checkout's fsmonitor setting", async () => {
		const repo = fixture();
		const ran = fsmonitorHook(repo);
		const copied = mutatedLibrary(repo.outside, [
			{ file: "tools/verify/lib/bootstrap.ts", from: '"-c", "core.fsmonitor=false", ', to: "" },
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env: gitEnvOf(repo) });
		expect(existsSync(ran)).toBe(true);
	});

	it("asks git for this file, the entry and each helper, and refuses each one git doesn't list", () => {
		const repo = fixture();
		const asked: (readonly string[])[] = [];
		const problems = checkStart(repo.dir, at(repo, ENTRY), [HELPER], {
			listed: (_root, rels) => {
				asked.push(rels);
				return [];
			},
		});
		expect(asked).toEqual([["tools/verify/lib/bootstrap.ts", ENTRY, HELPER]]);
		expect(problems.map(({ kind }) => kind)).toEqual(["unlisted", "unlisted", "unlisted"]);
	});

	it("reports a git that can't start as its own line, naming nothing", () => {
		const repo = fixture();
		const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env: noGit(repo) });
		expect(problems).toEqual([{ rel: "", kind: "git", code: 127 }]);
		for (const names of [false, true]) {
			expect(startLines(problems, names)).toEqual([gitLine(127), START_STOP_LINE]);
		}
	});

	it("reports a failing git as its own line", () => {
		const repo = fixture();
		// The same files in a folder no repository holds.
		const tree = path.join(repo.outside, "tree");
		for (const rel of [ENTRY, "tools/verify/lib/bootstrap.ts", ...HELPERS.gate]) {
			mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
			writeFileSync(path.join(tree, rel), "");
		}
		const env = gitEnvOf(repo);
		const problems = checkStart(tree, path.join(tree, ENTRY), HELPERS.gate, { env });
		expect(problems).toEqual([{ rel: "", kind: "git", code: 128 }]);
		expect(startLines(problems, true)).toEqual([gitLine(128), START_STOP_LINE]);
	});

	it("blames the start files once git's failure lists nothing", async () => {
		const repo = fixture();
		const copied = mutatedLibrary(repo.outside, [
			{
				file: "tools/verify/lib/bootstrap.ts",
				from: "if (code !== null) return code;",
				to: "if (code !== null) return [];",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const problems = copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
			env: noGit(repo),
		});
		expect(problems.length).toBeGreaterThan(0);
		expect(problems.every(({ kind }) => kind === "unlisted")).toBe(true);
		expect(copy.startLines(problems)).toEqual([
			`reserved tripwire: ${problems.length} start file(s) or folder(s) failed their kind check; nothing was loaded`,
			START_STOP_LINE,
		]);
	});

	// On Windows, Node's spawn looks for git in the child's working folder first unless this process's
	// own environment says not to, which the start check does before it starts git. A harmless
	// program stands in git.exe's place; elsewhere only PATH is searched.
	it("reports the same git line on every platform, and never asks a git.exe in the root", () => {
		const repo = fixture();
		const ran = path.join(repo.outside, "git-ran");
		if (windows) {
			const hostname = path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe");
			copyFileSync(hostname, at(repo, "git.exe"));
		} else {
			writeFileSync(at(repo, "git"), `#!/bin/sh\necho ran > '${ran}'\n`, { mode: 0o755 });
		}
		const kept = process.env[SEARCH_SETTING];
		delete process.env[SEARCH_SETTING];
		try {
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env: noGit(repo) });
			expect(problems).toEqual([{ rel: "", kind: "git", code: 127 }]);
			expect(startLines(problems)).toEqual([gitLine(127), START_STOP_LINE]);
		} finally {
			if (kept === undefined) delete process.env[SEARCH_SETTING];
			else process.env[SEARCH_SETTING] = kept;
		}
		expect(existsSync(ran)).toBe(false);
	});

	// A child looks a command up in an empty or relative PATH entry from its working folder, here the
	// checkout. Every host: a program stands in for git in the folder the entry names, and comes first.
	it.each(["", ".", "sub"])(
		"lists the start files with the git on PATH's absolute entries, never a program in the checkout that the entry %j first on PATH names",
		(entry) => {
			const repo = fixture();
			const folder = path.join(repo.dir, entry);
			const ran = path.join(repo.outside, "ran");
			mkdirSync(folder, { recursive: true });
			if (windows) {
				const hostname = path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe");
				copyFileSync(hostname, path.join(folder, "git.exe"));
			} else {
				writeFileSync(path.join(folder, "git"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`, {
					mode: 0o755,
				});
			}
			const env = gitEnvOf(repo);
			const named = Object.keys(env).filter((name) => name.toUpperCase() === "PATH");
			const rest = Object.entries(env).filter(([name]) => !named.includes(name));
			const first = `${entry}${path.delimiter}${env[named[0] ?? "PATH"] ?? ""}`;
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: { ...Object.fromEntries(rest), PATH: first },
			});
			expect(problems).toEqual([]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// pnpm puts the root's and a package's node_modules/.bin first on a script's PATH, and a caller's
	// PATH may name a folder of the checkout in any spelling. Every host: a program stands in for git
	// where the entry leads, and comes first.
	it.each(checkoutEntries())(
		"lists the start files with a git outside the checkout, never the program that %s first on PATH leads to",
		(_label, plant) => {
			const repo = fixture();
			const { entry, ran } = plant(repo);
			const env = gitEnvOf(repo);
			const named = Object.keys(env).filter((name) => name.toUpperCase() === "PATH");
			const rest = Object.entries(env).filter(([name]) => !named.includes(name));
			const first = `${entry}${path.delimiter}${env[named[0] ?? "PATH"] ?? ""}`;
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: { ...Object.fromEntries(rest), PATH: first },
			});
			expect(problems).toEqual([]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// On Windows a real folder whose name ends in a dot, beside the root or above it, holds what Node
	// finds through the entry, while Windows' PATH search drops the dot and reaches the checkout.
	it.each(twinEntries())(
		"lists the start files with a git outside the checkout, never the program that an entry through %s first on PATH leads to",
		(_label, plant) => {
			const repo = fixture({ name: "outer/repo" });
			const { entry, ran } = plant(repo);
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: firstOnPath(repo, entry),
			});
			expect(problems).toEqual([]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// Elsewhere a child reads /proc/self as its own, and its working folder there is the checkout.
	it.runIf(!windows)(
		"lists the start files with a git outside the checkout, never the program in the root that /proc/self/cwd first on PATH leads to",
		() => {
			const repo = fixture();
			const ran = path.join(repo.outside, "ran");
			writeFileSync(path.join(repo.dir, "git"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`, {
				mode: 0o755,
			});
			const problems = checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: firstOnPath(repo, "/proc/self/cwd"),
			});
			expect(problems).toEqual([]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// The index changed under the tree: git would check out a link, a submodule or a conflict at the
	// helper, not the regular file the other rules checked.
	const indexed: readonly (readonly [string, (repo: TempRepo) => void])[] = [
		["a link", (repo) => repo.indexLink(HELPER, "elsewhere.ts")],
		["a submodule", (repo) => repo.gitlink(HELPER, repo.git("rev-parse", "HEAD"))],
		["an unmerged entry", (repo) => unmerged(repo, HELPER)],
	];

	it("refuses a helper git lists as a link, a submodule or an unmerged entry, though a regular file is on disk", () => {
		for (const [label, plant] of indexed) {
			const repo = fixture();
			plant(repo);
			expect([label, nodeFs.lstat(at(repo, HELPER)).isFile()]).toEqual([label, true]);
			expect([label, check(repo)]).toEqual([label, [{ rel: HELPER, kind: "unlisted" }]]);
		}
	});

	it("lists such a helper once git's mode filter or stage filter is dropped", async () => {
		const filter = 'if (stage === "0" && REGULAR.has(mode))';
		const listedBy = async (to: string): Promise<string[]> => {
			const base = fixture();
			const copied = mutatedLibrary(base.outside, [
				{ file: "tools/verify/lib/bootstrap.ts", from: filter, to },
			]);
			const copy = (await import(
				copied("tools/verify/lib/bootstrap.ts")
			)) as typeof import("../lib/bootstrap.ts");
			return indexed.flatMap(([label, plant]) => {
				const repo = fixture();
				plant(repo);
				const env = gitEnvOf(repo);
				const problems = copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env });
				return problems.length === 0 ? [label] : [];
			});
		};
		expect(await listedBy('if (stage === "0")')).toEqual(["a link", "a submodule"]);
		expect(await listedBy("if (REGULAR.has(mode))")).toEqual(["an unmerged entry"]);
	});

	// Found by lstat and realpath, with the same real path, but not in its folder's listing, as a short
	// name is.
	const hidden: StartOps = {
		...nodeFs,
		readdir: (dir) => nodeFs.readdir(dir).filter((entry) => entry.name !== "listing.ts"),
	};

	it("refuses a helper its folder's listing doesn't hold, though lstat and realpath find it", () => {
		expect(check(fixture(), { ops: hidden })).toEqual([{ rel: HELPER, kind: "unreadable" }]);
	});

	it("passes such a helper once a name missing from its folder's listing is let through", async () => {
		const repo = fixture();
		const copied = mutatedLibrary(repo.outside, [
			{
				file: "tools/verify/lib/bootstrap.ts",
				from: 'if (rules.has("listing-flag") && flagged === undefined) return "unreadable";',
				to: "",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const env = gitEnvOf(repo);
		expect(copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, { env, ops: hidden })).toEqual(
			[],
		);
	});

	// Windows' default: a link is checked out as a small regular file holding its target.
	it("refuses a helper git lists as a link while Windows checks it out as a file", () => {
		const repo = fixture();
		repo.git("config", "core.symlinks", "false");
		repo.indexLink(HELPER, "elsewhere.ts");
		rmSync(at(repo, HELPER));
		repo.git("checkout-index", "--force", "--", HELPER);
		expect(readFileSync(at(repo, HELPER), "utf8")).toBe("elsewhere.ts");
		expect(nodeFs.lstat(at(repo, HELPER)).isFile()).toBe(true);
		expect(check(repo)).toEqual([{ rel: HELPER, kind: "unlisted" }]);
	});
});

// Each rule's own fixture: what only that rule refuses.
describe("mutations: each checkStart rule removed lets its fixture through", () => {
	const helper = (repo: TempRepo): string => at(repo, HELPER);
	const cases: readonly (readonly [StartRule, (repo: TempRepo) => StartOps | undefined])[] = [
		[
			"listing-flag",
			// A reparse point that lstat calls a regular file, as Windows lists some.
			() => ({
				...nodeFs,
				readdir: (dir) =>
					nodeFs
						.readdir(dir)
						.map((entry) =>
							entry.name === "listing.ts"
								? { name: entry.name, isSymbolicLink: () => true }
								: entry,
						),
			}),
		],
		[
			"lstat",
			(repo) => ({
				...nodeFs,
				lstat: (file) => {
					const stat = nodeFs.lstat(file);
					if (file !== helper(repo)) return stat;
					return {
						nlink: stat.nlink,
						isFile: () => true,
						isDirectory: () => false,
						isSymbolicLink: () => true,
					};
				},
			}),
		],
		[
			"realpath",
			(repo) => ({
				...nodeFs,
				realpath: (file) =>
					file === helper(repo) ? path.join(repo.outside, "listing.ts") : nodeFs.realpath(file),
			}),
		],
		[
			"nlink",
			(repo) => {
				repo.hardlink("tools/verify/lib/copy.ts", HELPER);
				return undefined;
			},
		],
		[
			"git-listed",
			(repo) => {
				repo.git("rm", "-q", "--cached", "--", HELPER);
				repo.ignore(HELPER);
				return undefined;
			},
		],
	];

	it("covers every rule", () => {
		expect(START_RULES).toEqual(["listing-flag", "lstat", "realpath", "nlink", "git-listed"]);
		expect(cases.map(([rule]) => rule)).toEqual(START_RULES);
	});

	it.each(cases)("%s", (rule, plant) => {
		const repo = fixture();
		const ops = plant(repo);
		const options = ops === undefined ? {} : { ops };
		expect(check(repo, options).length).toBe(1);
		expect(check(repo, { ...options, rules: without(rule) })).toEqual([]);
	});
});

describe("the start check's lines", () => {
	it("prints nothing for no problem, else one count line and the stop line", () => {
		expect(startLines([])).toEqual([]);
		const problems: StartProblem[] = [
			{ rel: "tools/verify/lib/gate.ts", kind: "link" },
			{ rel: "tools/verify/lib/listing.ts", kind: "unlisted" },
		];
		expect(startLines(problems)).toEqual([
			"reserved tripwire: 2 start file(s) or folder(s) failed their kind check; nothing was loaded",
			"reserved tripwire: stopped before anything was built or tested. Reserved code may sit only in the allowed reserved roots, and no Rust or Cargo may use a reserved name or feature, until that code has its own reviewed gating design; every listed file, every file one of them names and every file a tool would pick up from a folder it scans must be a regular, listed file of this checkout, inside real folders. Don't open the files or follow the links: send this log's path to the reserved files' maintainer.",
		]);
		expect(startLines(problems, true)[0]).toBe(
			"reserved tripwire: 2 start file(s) or folder(s) failed their kind check; nothing was loaded: tools/verify/lib/gate.ts (link), tools/verify/lib/listing.ts (unlisted)",
		);
	});

	it("keeps its stop line equal to the tripwire's", () => {
		expect(START_STOP_LINE).toBe(STOP_LINE);
	});
});

describe("gitChildEnv", () => {
	it("equals withoutReservedTests plus windowsChildEnv, without the repository variables", () => {
		const env: NodeJS.ProcessEnv = {
			PATH: "/bin",
			DRAFTYAK_RESERVED_TESTS: "1",
			draftyak_reserved_tests: "1",
			GIT_DIR: "/elsewhere/.git",
			git_work_tree: "/elsewhere",
			GIT_INDEX_FILE: "/elsewhere/index",
			GIT_CEILING_DIRECTORIES: "/",
			GIT_OPTIONAL_LOCKS: "1",
			GIT_CONFIG_GLOBAL: "/home/x/.gitconfig",
			nodefaultcurrentdirectoryinexepath: "0",
		};
		const repoVars = new Set(GIT_REPO_VARS.map((name) => name.toUpperCase()));
		const kept = Object.fromEntries(
			Object.entries(env).filter(
				([name]) =>
					!repoVars.has(name.toUpperCase()) && name.toUpperCase() !== "GIT_OPTIONAL_LOCKS",
			),
		);
		const expected = Object.fromEntries(
			Object.entries({
				...windowsChildEnv(kept),
				...withoutReservedTests(env),
				GIT_OPTIONAL_LOCKS: "0",
			}).filter(([, value]) => value !== undefined),
		);
		expect(gitChildEnv(env)).toEqual(expected);
		expect(Object.keys(gitChildEnv(env)).some((name) => /reserved_tests/i.test(name))).toBe(false);
		expect(gitChildEnv(env).GIT_CONFIG_GLOBAL).toBe("/home/x/.gitconfig");
	});

	it("clears every variable spikes/kit/repo.ts clears, and the two that move discovery", () => {
		const kit = readFileSync(path.join(ownRepo, "spikes", "kit", "repo.ts"), "utf8");
		const block = /const REPO_VARS = new Set\(\[([\s\S]*?)\]\);/.exec(kit)?.[1] ?? "";
		const names = [...block.matchAll(/"(GIT_[A-Z_]+)"/g)].map((match) => match[1]);
		expect(names.length).toBeGreaterThan(10);
		expect([...GIT_REPO_VARS]).toEqual([
			...names,
			"GIT_CEILING_DIRECTORIES",
			"GIT_DISCOVERY_ACROSS_FILESYSTEM",
		]);
	});
});

describe("absolutePathOnly", () => {
	it("keeps PATH's absolute entries as Windows reads them, under the one spelling Node passes on", () => {
		const given = ".;sub;C:\\git\\cmd;;C:rel;\\root;\\\\srv\\share;D:/bin;.\\x";
		expect(absolutePathOnly({ PATH: given, X: "1" }, true)).toEqual({
			X: "1",
			PATH: "C:\\git\\cmd;\\\\srv\\share;D:/bin",
		});
		// Windows drops an entry's quotes, and a quoted entry runs on to its closing quote, ; and all.
		const quoted = `"C:\\q";'C:\\a;b';"sub;C:\\x";".\\y";C:\\O'Brien\\bin;'C:\\open;z`;
		expect(absolutePathOnly({ PATH: quoted }, true)).toEqual({
			PATH: `"C:\\q";'C:\\a;b';C:\\O'Brien\\bin;'C:\\open;z`,
		});
		// Past the one leading and one trailing quote Windows drops, two separators alone name the
		// working folder's drive root; a UNC path needs more.
		const rooted = `\\\\;//;\\\\";'\\\\';//";"\\\\";\\\\srv\\share";"//srv/share"`;
		expect(absolutePathOnly({ PATH: rooted }, true)).toEqual({
			PATH: `\\\\srv\\share";"//srv/share"`,
		});
		expect(absolutePathOnly({ Path: "C:\\a", PATH: "sub;C:\\b", path: "C:\\c" }, true)).toEqual({
			PATH: "C:\\b",
		});
		// Left with no PATH, a Windows child would search this process's own.
		expect(absolutePathOnly({ X: "1" }, true)).toEqual({ X: "1", PATH: "" });
		expect(absolutePathOnly({ PATH: ".;sub" }, true)).toEqual({ PATH: "" });
	});

	it("keeps PATH's absolute entries as the other systems read them, and drops a PATH left empty", () => {
		expect(absolutePathOnly({ PATH: ".:/usr/bin::sub:/bin:./x", Path: "." }, false)).toEqual({
			PATH: "/usr/bin:/bin",
			Path: ".",
		});
		// An empty PATH names the working folder; with none, the system's default path is absolute.
		expect(absolutePathOnly({ PATH: ".::sub", X: "1" }, false)).toEqual({ X: "1" });
		expect(absolutePathOnly({ X: "1" }, false)).toEqual({ X: "1" });
	});

	// A folder below the root that isn't there yet goes by its own path, and a link outside the
	// checkout to the root by its real one.
	it("drops an entry that is the root or a folder below it, by its own path or its real one, once given the root", () => {
		const repo = fixture();
		const linked = path.join(repo.outside, "to-root");
		symlinkSync(repo.dir, linked, windows ? "junction" : "dir");
		const entries = [path.join(repo.dir, "none", "bin"), repo.outside, linked, repo.dir];
		const given = entries.join(path.delimiter);
		expect(absolutePathOnly({ PATH: given, X: "1" }, undefined, repo.dir)).toEqual({
			X: "1",
			PATH: repo.outside,
		});
		expect(absolutePathOnly({ PATH: given })).toEqual({ PATH: given });
	});

	// Folders beside the checkout whose names start with the root's own are outside it.
	const besideRoot = (repo: TempRepo): string => {
		const beside = [`${repo.dir}-x`, `${repo.dir}2`].map((dir) => path.join(dir, "bin"));
		for (const dir of beside) mkdirSync(dir, { recursive: true });
		return [...beside, repo.outside].join(path.delimiter);
	};

	it("keeps a folder beside the root whose name starts with the root's, once given the root", () => {
		const repo = fixture();
		const given = besideRoot(repo);
		expect(absolutePathOnly({ PATH: given }, undefined, repo.dir)).toEqual({ PATH: given });
	});

	it("drops such a folder once the compare with the root leaves out the separator", async () => {
		const repo = fixture();
		const copied = mutatedLibrary(repo.outside, [
			{ file: "tools/verify/lib/bootstrap.ts", from: "{top}/`)", to: "{top}`)" },
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		expect(copy.absolutePathOnly({ PATH: besideRoot(repo) }, undefined, repo.dir)).toEqual({
			PATH: repo.outside,
		});
	});

	// Where the root has no file number, the compare by name is the only one: it drops the root and a
	// folder below it in each spelling, as the platform compares paths.
	it("drops the root and a folder below it in each spelling by name alone, once the compare by file number is left out", async () => {
		const repo = fixture();
		const sub = path.join(repo.dir, "sub");
		mkdirSync(sub);
		const copied = mutatedLibrary(repo.outside, [
			{
				file: "tools/verify/lib/bootstrap.ts",
				from: "if (named || home === null) return named;",
				to: "return named;",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const spellings = windows ? [sub, sub.replaceAll("\\", "/"), sub.toLowerCase()] : [sub];
		for (const entry of [repo.dir, ...spellings]) {
			const given = [entry, repo.outside].join(path.delimiter);
			expect([entry, copy.absolutePathOnly({ PATH: given }, undefined, repo.dir)]).toEqual([
				entry,
				{ PATH: repo.outside },
			]);
		}
	});

	// Windows' PATH search drops a trailing dot from a name, which Node's paths keep, so an entry Node
	// finds nothing at may still reach the checkout: it goes wherever it points.
	it("drops an entry Node can't place by a real path or a file number, as a missing folder beside the checkout, once given the root", () => {
		const repo = fixture();
		const missing = path.join(repo.outside, "none", "bin");
		const given = [missing, repo.outside].join(path.delimiter);
		expect(absolutePathOnly({ PATH: given, X: "1" }, undefined, repo.dir)).toEqual({
			X: "1",
			PATH: repo.outside,
		});
		expect(absolutePathOnly({ PATH: given })).toEqual({ PATH: given });
	});

	// Windows' PATH search keeps a trailing space in a name, so it doesn't follow these into the
	// checkout; they go all the same.
	it("drops a folder below the root with a trailing space after the root's, its parent's or its own name, in each spelling, once given the root", () => {
		const repo = fixture();
		const spaced = windows
			? trailingEntries().filter(([label]) => label.includes("trailing space"))
			: [];
		expect(spaced.length).toBe(windows ? 12 : 0);
		for (const [label, plant] of spaced) {
			const given = [plant(repo).entry, repo.outside].join(path.delimiter);
			expect([label, absolutePathOnly({ PATH: given }, undefined, repo.dir)]).toEqual([
				label,
				{ PATH: repo.outside },
			]);
		}
	});

	it("keeps an entry Node can't place once that check is left out", async () => {
		const base = fixture();
		const copied = mutatedLibrary(base.outside, [
			{ file: "tools/verify/lib/bootstrap.ts", from: "placed(at) && ", to: "" },
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const missing = path.join(base.outside, "none", "bin");
		expect(copy.absolutePathOnly({ PATH: missing }, undefined, base.dir)).toEqual({
			PATH: missing,
		});
	});

	// A child's PATH search may read such an entry as another folder than Node does: on Windows a name
	// ending in a dot (a . or .. too), here a real folder Node places; elsewhere a .. or a path below
	// /proc. The POSIX reading drops /x/.. beside a / it keeps on every host.
	it("drops an entry with a folder name ending in a dot, or elsewhere one with a .. or below /proc, and keeps ordinary ones, once given the root", () => {
		const repo = fixture();
		const ordinary = [path.join(repo.outside, "a.b"), path.join(repo.outside, ".x"), repo.outside];
		for (const dir of ordinary) mkdirSync(dir, { recursive: true });
		const dotted = path.join(repo.outside, "x.");
		if (windows) mkdirSync(`\\\\?\\${dotted}`);
		const odd = windows
			? [
					dotted,
					`"${dotted}"`,
					[repo.outside, "a.b", "..", "a.b"].join("\\"),
					[repo.outside, ".", "a.b"].join("/"),
				]
			: [
					"/proc/self/cwd",
					"/proc",
					"//proc/self/cwd",
					"/x/../proc/self/cwd",
					[repo.outside, "a.b", "..", "a.b"].join("/"),
				];
		const given = [...odd, ...ordinary].join(path.delimiter);
		expect(absolutePathOnly({ PATH: given }, undefined, repo.dir)).toEqual({
			PATH: ordinary.join(path.delimiter),
		});
		expect(absolutePathOnly({ PATH: given })).toEqual({ PATH: given });
		expect(absolutePathOnly({ PATH: "/x/..:/" }, false, repo.dir)).toEqual({ PATH: "/" });
	});

	// The control: through each such entry the search runs the program planted in the checkout.
	it("runs the program an entry through a folder name ending in a dot, or elsewhere through /proc/self/cwd or a climb out through a link inside the checkout, leads to, once that check is left out", async () => {
		const base = fixture();
		const copied = mutatedLibrary(base.outside, [
			{ file: "tools/verify/lib/bootstrap.ts", from: "readsAlike(at, windows) && ", to: "" },
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const proc: EntryCase = [
			"/proc/self/cwd",
			(repo) => {
				const ran = path.join(repo.outside, "ran");
				writeFileSync(path.join(repo.dir, "git"), `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`, {
					mode: 0o755,
				});
				return { entry: "/proc/self/cwd", ran };
			},
		];
		const climbing = checkoutEntries().filter(([label]) => label.includes("climbing out"));
		const cases = windows ? twinEntries() : [proc, ...climbing];
		expect(cases.length).toBeGreaterThanOrEqual(windows ? 4 : 2);
		for (const [label, plant] of cases) {
			const repo = fixture({ name: "outer/repo" });
			const problems = copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: firstOnPath(repo, plant(repo).entry),
			});
			expect([label, problems]).toEqual([label, [{ rel: "", kind: "git", code: 1 }]]);
		}
	});

	// On Windows the program that a trailing dot after the root's or its parent's name leads to then
	// answers for the start check's git: Node places no such entry, and its name ends in a dot.
	it("runs the program a trailing dot after the root's or its parent's name leads to, once the dot check and the place check are left out", async () => {
		const base = fixture();
		const copied = mutatedLibrary(base.outside, [
			{
				file: "tools/verify/lib/bootstrap.ts",
				from: "readsAlike(at, windows) && placed(at) && ",
				to: "",
			},
		]);
		const copy = (await import(
			copied("tools/verify/lib/bootstrap.ts")
		)) as typeof import("../lib/bootstrap.ts");
		const dotted = windows
			? trailingEntries().filter(([label]) => label.includes("trailing dot after the root's"))
			: [];
		expect(dotted.length).toBe(windows ? 8 : 0);
		for (const [label, plant] of dotted) {
			const repo = fixture();
			const problems = copy.checkStart(repo.dir, at(repo, ENTRY), HELPERS.gate, {
				env: firstOnPath(repo, plant(repo).entry),
			});
			expect([label, problems]).toEqual([label, [{ rel: "", kind: "git", code: 1 }]]);
		}
	});
});

describe("placed", () => {
	it("places an entry by its file number where its real path fails, and not one with neither", () => {
		const fails = (): never => {
			throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
		};
		const entry = path.join(path.parse(ownRepo).root, "none", "bin");
		const numbered = { realpath: fails, stat: () => ({ dev: 3n, ino: 7n }) };
		expect(placed(entry, numbered)).toBe(true);
		expect(placed(entry, { realpath: fails, stat: fails })).toBe(false);
		// A file system that gives no file number.
		expect(placed(entry, { realpath: fails, stat: () => ({ dev: 3n, ino: 0n }) })).toBe(false);
		expect(placed(entry, { realpath: (file) => file, stat: fails })).toBe(true);
	});
});

describe("realRoot", () => {
	it("is the real folder depth folders above an entry's, or that path where none is real", () => {
		expect(same(realRoot(path.join(ownRepo, "tools", "verify"), 2), ownRepo)).toBe(true);
		const repo = fixture();
		const none = path.join(repo.outside, "none", "x", "y");
		expect(realRoot(none, 1)).toBe(path.join(repo.outside, "none", "x"));
	});
});

describe("HELPERS", () => {
	it("pins each entry's helper set", () => {
		const gate = [
			"tools/verify/lib/gate.ts",
			"tools/verify/lib/listing.ts",
			"tools/verify/lib/references.ts",
			"tools/verify/lib/discovery.ts",
			"tools/verify/lib/hooks.ts",
			"tools/verify/lib/workspace-policy.ts",
			"tools/verify/reserved-tripwire.ts",
			"tools/verify/lib/safe-fs.ts",
			"tools/verify/lib/rust-source.ts",
			"tools/verify/lib/imports.ts",
			"tools/verify/lib/allowed.ts",
			"tools/verify/lib/pins.ts",
			"reserved-tests.ts",
		];
		const spawn = ["tools/verify/lib/spawn.ts", "tools/verify/lib/tools.ts"];
		expect(HELPERS).toEqual({
			gate,
			preinstall: [
				"tools/verify/lib/hooks.ts",
				"tools/verify/lib/listing.ts",
				"tools/verify/lib/safe-fs.ts",
				"tools/verify/lib/workspace-policy.ts",
				"tools/verify/lib/allowed.ts",
				"tools/verify/lib/pins.ts",
				"reserved-tests.ts",
			],
			proof: [...gate, "tools/verify/lib/proof.ts", ...spawn],
			turbo: [...gate, ...spawn],
			verify: [...gate, "tools/verify/lib/registry.ts", "tools/verify/lib/context.ts", ...spawn],
			prefetch: [...gate, "tools/verify/prefetch.ts", ...spawn],
			kitOff: ["spikes/kit/off.ts", "reserved-tests.ts"],
			kitGate: ["tools/verify/gate.ts"],
			kitRun: ["spikes/kit/runner.ts", "spikes/kit/repo.ts", "spikes/kit/exec.ts"],
		});
	});
});
