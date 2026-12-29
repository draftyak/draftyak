import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { workspaceGlobs, workspaceGlobsOf } from "../../../reserved-tests.ts";
import {
	envFolders,
	type GitRunner,
	LISTING_CHECKS,
	type ListingCheck,
	type ListingProblem,
	listCheckout,
	listingLines,
	lockfileProblems,
	PACKAGE_INPUTS,
	packageDirs,
	packageInputs,
	pnpmFolders,
	REVIEWED_BINS,
	REVIEWED_ENV,
	regularListed,
	viteFiles,
} from "../lib/listing.ts";
import { Checkout, type FsOps, nodeFs } from "../lib/safe-fs.ts";
import {
	checkoutEntries,
	gitEnvOf,
	mutatedLibrary,
	nested,
	ownRepo,
	readerSpy,
	scrub,
	type TempRepo,
	type TempRepoOptions,
	tempRepo,
	twinEntries,
	unmerged,
	word,
} from "./temp-repo.ts";

// The checkout's one git listing, on synthetic repositories. Compared paths are scrubbed.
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

function fixture(
	files: Readonly<Record<string, string>> = {},
	options: TempRepoOptions = {},
): TempRepo {
	const repo = tempRepo(options);
	repos.push(repo);
	const base = {
		"pnpm-workspace.yaml": "packages:\n  - pkgs/*\n  - solo\n",
		"package.json": '{ "name": "fixture" }\n',
		"pkgs/a/package.json": '{ "name": "a" }\n',
		"pkgs/a/src/index.ts": "export {};\n",
		"run.sh": "echo\n",
	};
	for (const [file, text] of Object.entries({ ...base, ...files })) repo.write(file, text);
	repo.commit();
	repo.executable("run.sh");
	repo.commit("modes");
	return repo;
}

const list = (repo: TempRepo, options: Parameters<typeof listCheckout>[1] = {}) =>
	listCheckout(repo.dir, { env: gitEnvOf(repo), ...options });

// A harmless program named for git in `dir` below the checkout ("" and "." for the root): on Windows
// a copy of hostname.exe, elsewhere a script that leaves a marker beside the checkout.
function plantGit(repo: TempRepo, dir: string): { readonly rel: string; readonly ran: string } {
	const name = process.platform === "win32" ? "git.exe" : "git";
	const folder = path.join(repo.dir, dir);
	const ran = path.join(repo.outside, "ran");
	mkdirSync(folder, { recursive: true });
	if (process.platform === "win32") {
		const hostname = path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe");
		copyFileSync(hostname, path.join(folder, name));
	} else {
		const script = `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`;
		writeFileSync(path.join(folder, name), script, { mode: 0o755 });
	}
	return { rel: dir === "" || dir === "." ? name : `${dir}/${name}`, ran };
}

// The repository's git environment with `entry` first on its one PATH.
function firstOnPath(repo: TempRepo, entry: string): NodeJS.ProcessEnv {
	const env = gitEnvOf(repo);
	const named = Object.keys(env).filter((name) => name.toUpperCase() === "PATH");
	const rest = Object.entries(env).filter(([name]) => !named.includes(name));
	const given = env[named[0] ?? "PATH"] ?? "";
	return { ...Object.fromEntries(rest), PATH: `${entry}${path.delimiter}${given}` };
}

const without = (check: ListingCheck): ListingCheck[] =>
	LISTING_CHECKS.filter((item) => item !== check);

const foldsCase = process.platform === "win32" || process.platform === "darwin";

// git's answers for `repo`: an index of `index` and the untracked files `others`.
const answers =
	(repo: TempRepo, index: readonly string[], others: readonly string[]): GitRunner =>
	async (args) => {
		if (args.includes("rev-parse")) return { code: 0, stdout: `${repo.dir}\n` };
		const records = args.includes("-o")
			? others
			: index.map((file) => `100644 ${"0".repeat(40)} 0\t${file}`);
		return { code: 0, stdout: records.map((record) => `${record}\0`).join("") };
	};
// An index and untracked files that hold names differing only in letter case.
const CASED = [
	["a.ts", "A.ts", "pkgs/b.ts"],
	["PKGS/B.TS", "c.ts"],
] as const;

// The library a case runs: the real one, or a mutated copy, whose objects never meet the real ones.
interface Library {
	readonly Checkout: typeof Checkout;
	readonly packageDirs: typeof packageDirs;
	readonly packageInputs: typeof packageInputs;
	readonly regularListed: typeof regularListed;
}
const REAL: Library = { Checkout, packageDirs, packageInputs, regularListed };

async function copyWith(changes: Parameters<typeof mutatedLibrary>[1]): Promise<Library> {
	const at = mutatedLibrary(copies, changes);
	const lib = (await import(
		at("tools/verify/lib/listing.ts")
	)) as typeof import("../lib/listing.ts");
	const safe = (await import(
		at("tools/verify/lib/safe-fs.ts")
	)) as typeof import("../lib/safe-fs.ts");
	return { ...lib, Checkout: safe.Checkout };
}

describe("listCheckout", () => {
	it("lists the index with its modes and the untracked files git doesn't ignore, at the real root", async () => {
		const repo = fixture();
		repo.ignore("ignored.ts");
		repo.write("ignored.ts", "");
		repo.write("new.ts", "");
		const { listing, problems } = await list(repo);
		expect(problems).toEqual([]);
		expect(listing?.root).toBe(repo.dir);
		expect(listing?.entries).toEqual([
			{ mode: "100644", path: "package.json" },
			{ mode: "100644", path: "pkgs/a/package.json" },
			{ mode: "100644", path: "pkgs/a/src/index.ts" },
			{ mode: "100644", path: "pnpm-workspace.yaml" },
			{ mode: "100755", path: "run.sh" },
		]);
		expect(listing?.untracked).toEqual(["new.ts"]);
	});

	it("lists the same files whatever GIT_INDEX_FILE, GIT_WORK_TREE or GIT_DIR say", async () => {
		const repo = fixture();
		const other = fixture({ "elsewhere.ts": "" });
		const index = path.join(repo.outside, "index");
		spawnSync("git", ["read-tree", "--empty"], {
			cwd: repo.dir,
			env: { ...gitEnvOf(repo), GIT_INDEX_FILE: index },
		});
		const clean = await list(repo);
		for (const redirect of [
			{ GIT_INDEX_FILE: index },
			{ GIT_WORK_TREE: other.dir },
			{ GIT_DIR: path.join(other.dir, ".git") },
			{ git_dir: path.join(other.dir, ".git"), GIT_CEILING_DIRECTORIES: repo.outside },
		]) {
			expect(await list(repo, { env: { ...gitEnvOf(repo), ...redirect } })).toEqual(clean);
		}
	});

	it("mutation: with the child environment passed as is, GIT_INDEX_FILE changes the listing", async () => {
		const repo = fixture();
		const index = path.join(repo.outside, "index");
		spawnSync("git", ["read-tree", "--empty"], {
			cwd: repo.dir,
			env: { ...gitEnvOf(repo), GIT_INDEX_FILE: index },
		});
		const clean = await list(repo);
		const env = { ...gitEnvOf(repo), GIT_INDEX_FILE: index };
		const redirected = await list(repo, { env, childEnv: (given) => given });
		expect(redirected).not.toEqual(clean);
		expect(redirected.listing?.entries).toEqual([]);
	});

	it("runs git without the flag or the repository variables, without fsmonitor, at the root", async () => {
		const calls: { args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
		const git: GitRunner = async (args, options) => {
			calls.push({ args, ...options });
			return { code: 0, stdout: args.includes("rev-parse") ? `${repo.dir}\n` : "" };
		};
		const repo = fixture();
		const env = {
			...gitEnvOf(repo),
			DRAFTYAK_RESERVED_TESTS: "1",
			Draftyak_Reserved_Tests: "1",
			GIT_DIR: "x",
		};
		expect((await listCheckout(repo.dir, { env, git })).problems).toEqual([]);
		expect(calls.map(({ args }) => args)).toEqual([
			["-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
			["-c", "core.fsmonitor=false", "ls-files", "-s", "-z"],
			["-c", "core.fsmonitor=false", "ls-files", "-o", "--exclude-standard", "-z"],
		]);
		for (const call of calls) {
			expect(call.cwd).toBe(repo.dir);
			expect(
				Object.keys(call.env).filter((name) => /^(?:draftyak_reserved_tests|git_dir)$/i.test(name)),
			).toEqual([]);
			expect(call.env.GIT_OPTIONAL_LOCKS).toBe("0");
		}
	});

	// On Windows, Node's spawn looks for git in the working folder first unless this process's own
	// environment says not to, which no child's environment can. A harmless program stands in
	// git.exe's place in the root; this process runs without the setting until the listing sets it.
	it.runIf(process.platform === "win32")(
		"runs the git on PATH, not a git.exe in the root, even when this process has no search setting",
		async () => {
			const repo = fixture();
			copyFileSync(
				path.join(process.env.SystemRoot ?? "", "System32", "hostname.exe"),
				path.join(repo.dir, "git.exe"),
			);
			const setting = "NoDefaultCurrentDirectoryInExePath";
			const name = Object.keys(process.env).find(
				(key) => key.toUpperCase() === setting.toUpperCase(),
			);
			const saved = name === undefined ? undefined : process.env[name];
			delete process.env[setting];
			try {
				const { listing, problems } = await list(repo);
				expect(problems).toEqual([]);
				expect(listing?.untracked).toEqual(["git.exe"]);
				expect(process.env[setting]).toBe("1");
			} finally {
				delete process.env[setting];
				if (name !== undefined && saved !== undefined) process.env[name] = saved;
			}
		},
	);

	// Elsewhere the system finds a bare command on PATH alone, so an executable named git in the
	// root never answers while PATH holds no empty or relative entry.
	it.runIf(process.platform !== "win32")(
		"runs the git on PATH, not an executable named git in the root",
		async () => {
			const repo = fixture();
			const ran = path.join(repo.outside, "ran");
			const script = `#!/bin/sh\necho ran > '${ran}'\nexit 1\n`;
			writeFileSync(path.join(repo.dir, "git"), script, { mode: 0o755 });
			const { listing, problems } = await list(repo);
			expect(problems).toEqual([]);
			expect(listing?.untracked).toEqual(["git"]);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// A child looks a command up in an empty or relative PATH entry from its working folder, here the
	// checkout. Every host: a program stands in for git in the folder the entry names, and comes first.
	it.each(["", ".", "sub"])(
		"runs the git on PATH's absolute entries, not a program in the checkout that the entry %j first on PATH names",
		async (entry) => {
			const repo = fixture();
			const planted = plantGit(repo, entry);
			const { listing, problems } = await list(repo, { env: firstOnPath(repo, entry) });
			expect(problems).toEqual([]);
			expect(listing?.untracked).toEqual([planted.rel]);
			expect(existsSync(planted.ran)).toBe(false);
		},
	);

	// pnpm puts the root's and a package's node_modules/.bin first on a script's PATH, and a caller's
	// PATH may name a folder of the checkout in any spelling. Every host: a program stands in for git
	// where the entry leads, and comes first.
	it.each(checkoutEntries())(
		"runs a git outside the checkout, never the program that %s first on PATH leads to",
		async (_label, plant) => {
			const repo = fixture();
			const { entry, ran } = plant(repo);
			const { listing, problems } = await list(repo, { env: firstOnPath(repo, entry) });
			expect(problems).toEqual([]);
			expect(listing?.root).toBe(repo.dir);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// On Windows a real folder whose name ends in a dot, beside the root or above it, holds what Node
	// finds through the entry, while Windows' PATH search drops the dot and reaches the checkout.
	it.each(twinEntries())(
		"runs a git outside the checkout, never the program that an entry through %s first on PATH leads to",
		async (_label, plant) => {
			const repo = fixture({}, { name: "outer/repo" });
			const { entry, ran } = plant(repo);
			const { listing, problems } = await list(repo, { env: firstOnPath(repo, entry) });
			expect(problems).toEqual([]);
			expect(listing?.root).toBe(repo.dir);
			expect(existsSync(ran)).toBe(false);
		},
	);

	// Elsewhere a child reads /proc/self as its own, and its working folder there is the checkout.
	it.runIf(process.platform !== "win32")(
		"runs a git outside the checkout, never the program in the root that /proc/self/cwd first on PATH leads to",
		async () => {
			const repo = fixture();
			const planted = plantGit(repo, "");
			const { listing, problems } = await list(repo, { env: firstOnPath(repo, "/proc/self/cwd") });
			expect(problems).toEqual([]);
			expect(listing?.untracked).toEqual([planted.rel]);
			expect(existsSync(planted.ran)).toBe(false);
		},
	);

	it.each([
		["rev-parse", 0],
		["ls-files -s", 1],
		["ls-files -o", 2],
	] as const)("checks nothing when git's %s exits non-zero", async (_label, failing) => {
		let call = 0;
		const repo = fixture();
		const git: GitRunner = async () => {
			const code = call++ === failing ? 128 : 0;
			return { code, stdout: code === 0 && call === 1 ? `${repo.dir}\n` : "" };
		};
		const result = await listCheckout(repo.dir, { git });
		expect(result).toEqual({ listing: null, problems: [{ kind: "git", code: 128 }] });
		expect(listingLines(result.problems)).toEqual([
			"reserved tripwire: git exited 128; nothing was checked",
		]);
	});

	it("refuses a root that isn't git's toplevel, a folder with no repository and a git that can't start", async () => {
		const repo = fixture();
		expect(await listCheckout(path.join(repo.dir, "pkgs"), { env: gitEnvOf(repo) })).toEqual({
			listing: null,
			problems: [{ kind: "toplevel" }],
		});
		const none = await listCheckout(repo.outside, { env: gitEnvOf(repo) });
		expect(none.listing).toBe(null);
		expect(none.problems.length).toBe(1);
		const gone = await listCheckout(path.join(repo.outside, "missing"), { env: gitEnvOf(repo) });
		expect(gone).toEqual({ listing: null, problems: [{ kind: "git", code: 127 }] });
	});

	it("refuses unmerged index entries and nested repositories, naming them only when asked", async () => {
		const repo = fixture();
		unmerged(repo, "pkgs/a/src/index.ts");
		nested(repo, "pkgs/inner");
		const { listing, problems } = await list(repo);
		expect(listing).toBe(null);
		expect(problems).toEqual([
			{ kind: "unmerged", paths: ["pkgs/a/src/index.ts"] },
			{ kind: "nested", paths: ["pkgs/inner"] },
		]);
		expect(listingLines(problems)).toEqual([
			"reserved tripwire: 1 unmerged index entry(ies); nothing was checked",
			"reserved tripwire: 1 nested repository(ies) that git doesn't list into; nothing was checked",
		]);
		expect(listingLines(problems, true)).toEqual([
			"reserved tripwire: 1 unmerged index entry(ies); nothing was checked: pkgs/a/src/index.ts",
			"reserved tripwire: 1 nested repository(ies) that git doesn't list into; nothing was checked: pkgs/inner",
		]);
	});

	it("pins the other lines", () => {
		const problems: ListingProblem[] = [{ kind: "git", code: 3 }, { kind: "toplevel" }];
		expect(listingLines(problems, true)).toEqual([
			"reserved tripwire: git exited 3; nothing was checked",
			"reserved tripwire: git listed another checkout than this one; nothing was checked",
		]);
		expect(listingLines([])).toEqual([]);
	});

	it.runIf(foldsCase)(
		"refuses listed paths that differ only in letter case where the host reads them as one, naming them only when asked",
		async () => {
			const repo = fixture();
			const [index, others] = CASED;
			const { listing, problems } = await listCheckout(repo.dir, {
				git: answers(repo, index, others),
			});
			const paths = ["A.ts", "PKGS/B.TS", "a.ts", "pkgs/b.ts"];
			expect([listing, problems]).toEqual([null, [{ kind: "folded", paths }]]);
			const line =
				"reserved tripwire: 4 listed path(s) differ only in letter case from another, which this platform reads as one; nothing was checked";
			expect(listingLines(problems)).toEqual([line]);
			expect(listingLines(problems, true)).toEqual([`${line}: ${paths.join(", ")}`]);
		},
	);

	it.runIf(!foldsCase)("keeps both paths on Linux, which reads them as two", async () => {
		const repo = fixture();
		const [index, others] = CASED;
		const { listing, problems } = await listCheckout(repo.dir, {
			git: answers(repo, index, others),
		});
		expect(problems).toEqual([]);
		expect(listing?.entries.map((entry) => entry.path)).toEqual(index);
		expect(listing?.untracked).toEqual(others);
	});
});

describe("mutations: each listing check removed lets its fixture through", () => {
	// Each check's case: its fixture is refused with every check and let through without that one.
	const REMOVED: Readonly<Record<ListingCheck, () => Promise<void>>> = {
		toplevel: async () => {
			const repo = fixture();
			const below = path.join(repo.dir, "pkgs");
			expect((await listCheckout(below, { env: gitEnvOf(repo) })).problems).toEqual([
				{ kind: "toplevel" },
			]);
			const loose = await listCheckout(below, {
				env: gitEnvOf(repo),
				checks: without("toplevel"),
			});
			expect(loose.problems).toEqual([]);
			expect(loose.listing).not.toBe(null);
		},
		unmerged: async () => {
			const repo = fixture();
			unmerged(repo, "pkgs/a/src/index.ts");
			expect((await list(repo)).problems.length).toBe(1);
			expect((await list(repo, { checks: without("unmerged") })).problems).toEqual([]);
		},
		nested: async () => {
			const repo = fixture();
			nested(repo, "pkgs/inner");
			expect((await list(repo)).problems.length).toBe(1);
			const loose = await list(repo, { checks: without("nested") });
			expect([loose.problems, loose.listing?.untracked]).toEqual([[], []]);
		},
		// Only a host that folds case reads the two paths as one.
		folded: async () => {
			const repo = fixture();
			const [index, others] = CASED;
			const git = answers(repo, index, others);
			expect((await listCheckout(repo.dir, { git })).problems.length).toBe(foldsCase ? 1 : 0);
			const loose = await listCheckout(repo.dir, { git, checks: without("folded") });
			expect([loose.problems, loose.listing?.entries.length]).toEqual([[], index.length]);
		},
	};

	it("runs every check, and has a case for each", () => {
		expect(LISTING_CHECKS).toEqual(["toplevel", "unmerged", "nested", "folded"]);
		expect(Object.keys(REMOVED)).toEqual([...LISTING_CHECKS]);
	});

	it.each(LISTING_CHECKS)("%s", async (check) => {
		const removed = REMOVED[check];
		if (removed === undefined) throw new Error(`no case for the ${check} check`);
		await removed();
	});
});

describe("packageDirs", () => {
	async function dirs(repo: TempRepo, lib: Library = REAL, fs?: FsOps) {
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const found = lib.packageDirs(new lib.Checkout(repo.dir, fs), listing);
		return {
			dirs: found.dirs.map(scrub),
			refused: found.refused.map(({ rel, kind }) => `${scrub(rel)}: ${kind}`),
		};
	}

	it("finds each package folder the workspace globs name, from listed manifests", async () => {
		const repo = fixture({
			"solo/package.json": "{}\n",
			"pkgs/b/package.yaml": "name: b\n",
			"pkgs/c/x.ts": "",
		});
		repo.write("pkgs/.cache/package.json", "{}\n");
		repo.write("pkgs/node_modules/package.json", "{}\n");
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a", "solo"],
			refused: ["pkgs/b/package.yaml: unsupported"],
		});
	});

	it("refuses a package folder's package.yaml or package.json5 of any kind, which pnpm reads and these checks don't", async () => {
		const repo = fixture({ "pkgs/b/package.yaml": "name: b\n", "pkgs/c/package.json": "{}\n" });
		repo.ignore("package.json5", "pkgs/c/package.yaml/");
		repo.write("pkgs/a/package.json5", "{}\n");
		repo.write("pkgs/c/package.yaml/x", "x\n");
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a", "pkgs/c"],
			refused: [
				"pkgs/a/package.json5: unsupported",
				"pkgs/b/package.yaml: unsupported",
				"pkgs/c/package.yaml: unsupported",
			],
		});
	});

	it("lets package.yaml make a package folder only in a copy with the old MANIFESTS", async () => {
		const repo = fixture({ "pkgs/b/package.yaml": "name: b\n" });
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a"],
			refused: ["pkgs/b/package.yaml: unsupported"],
		});
		const file = "tools/verify/lib/listing.ts";
		const copy = await copyWith([
			{
				file,
				from: 'const MANIFESTS = ["package.json"];',
				to: 'const MANIFESTS = ["package.json", "package.yaml", "package.json5"];',
			},
			{ file, from: 'new Set(["package.yaml", "package.json5"])', to: "new Set<string>()" },
		]);
		expect(await dirs(repo, copy)).toEqual({ dirs: ["pkgs/a", "pkgs/b"], refused: [] });
	});

	// Windows and macOS open Package.YAML for package.yaml; Linux doesn't.
	it("refuses Package.YAML on every platform", async () => {
		const repo = fixture({ "pkgs/b/Package.YAML": "name: b\n" });
		const kind = new Checkout(repo.dir).kindOf("pkgs/b/package.yaml");
		expect(kind).toBe(foldsCase ? "file" : "missing");
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a"],
			refused: ["pkgs/b/Package.YAML: unsupported"],
		});
	});

	it("takes a folder spelled Node_Modules as a package folder, as pnpm's glob does on every platform", async () => {
		const repo = fixture();
		repo.ignore("pkgs/Node_Modules/");
		repo.write("pkgs/Node_Modules/package.json", "{}\n");
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a"],
			refused: ["pkgs/Node_Modules/package.json: unlisted"],
		});
	});

	// pnpm 11's package search always leaves out **/bower_components/**, as it leaves out
	// node_modules, comparing names exactly.
	it("leaves out a glob's child named exactly bower_components, as pnpm does, and takes one spelled in another case", async () => {
		const repo = fixture({ "pkgs/bower_components/package.json": '{ "name": "bower" }\n' });
		expect(await dirs(repo)).toEqual({ dirs: ["pkgs/a"], refused: [] });
		const cased = fixture({ "pkgs/Bower_Components/package.json": '{ "name": "bower" }\n' });
		expect(await dirs(cased)).toEqual({ dirs: ["pkgs/Bower_Components", "pkgs/a"], refused: [] });
	});

	// pnpm's search compares the manifest's name exactly; Windows and macOS open PACKAGE.JSON for
	// package.json, and Linux doesn't.
	it("refuses a manifest whose name reads as package.json only in another case, and takes the folder as a package folder only for one spelled package.json, on every platform", async () => {
		const longS = `package.j${String.fromCharCode(0x17f)}on`;
		const kelvin = `pac${String.fromCharCode(0x212a)}age.json`;
		const repo = fixture({
			"pkgs/x/PACKAGE.JSON": '{ "name": "x" }\n',
			"pkgs/y/Package.json": '{ "name": "y" }\n',
			[`pkgs/z/${longS}`]: '{ "name": "z" }\n',
			[`pkgs/k/${kelvin}`]: '{ "name": "k" }\n',
		});
		expect(new Checkout(repo.dir).kindOf("pkgs/x/package.json")).toBe(
			foldsCase ? "file" : "missing",
		);
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a"],
			refused: [
				`pkgs/k/${kelvin}: unsupported`,
				"pkgs/x/PACKAGE.JSON: unsupported",
				"pkgs/y/Package.json: unsupported",
				`pkgs/z/${longS}: unsupported`,
			],
		});
	});

	it("the same trees in a copy that searches bower_components, and in one that takes a manifest by any spelling the platform opens", async () => {
		const file = "tools/verify/lib/listing.ts";
		const bower = fixture({ "pkgs/bower_components/package.json": '{ "name": "bower" }\n' });
		const searched = await copyWith([
			{
				file,
				from: 'new Set(["node_modules", "bower_components"])',
				to: 'new Set(["node_modules"])',
			},
		]);
		expect(await dirs(bower, searched)).toEqual({
			dirs: ["pkgs/a", "pkgs/bower_components"],
			refused: [],
		});
		const cased = fixture({ "pkgs/x/PACKAGE.JSON": '{ "name": "x" }\n' });
		const opened = await copyWith([
			{
				file,
				from: "else if (MANIFESTS.includes(name)) spelled.add(name);",
				to: "else if (MANIFESTS.includes(anyCase(name))) spelled.add(anyCase(name));",
			},
		]);
		expect(await dirs(cased, opened)).toEqual({
			dirs: foldsCase ? ["pkgs/a", "pkgs/x"] : ["pkgs/a"],
			refused: [],
		});
	});

	it("refuses a package folder that is a junction, and a manifest that is ignored", async () => {
		const repo = fixture();
		repo.link("pkgs/j", repo.outside, "junction");
		repo.ignore("pkgs/ghost/", "pkgs/a/package.yaml");
		repo.write("pkgs/ghost/package.json", "{}\n");
		repo.write("pkgs/a/package.yaml", "name: a\n");
		expect(await dirs(repo)).toEqual({
			dirs: ["pkgs/a"],
			refused: [
				"pkgs/a/package.yaml: unsupported",
				"pkgs/ghost/package.json: unlisted",
				"pkgs/j: link",
			],
		});
	});

	it("refuses a glob's folder that is a junction, reading nothing through it", async () => {
		const repo = fixture();
		repo.write("elsewhere/a/package.json", "{}\n");
		repo.commit();
		rmSync(path.join(repo.dir, "pkgs"), { recursive: true });
		repo.link("pkgs", path.join(repo.dir, "elsewhere"), "junction");
		expect((await dirs(repo)).refused).toEqual(["pkgs: link"]);
	});

	// pnpm and turbo follow a link, so nothing through one is listed or read.
	it("refuses a literal workspace entry that is a junction, as a link, reading nothing through it", async () => {
		const repo = fixture({ "elsewhere/package.json": "{}\n" });
		repo.link("solo", "elsewhere", "junction");
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const spy = readerSpy(repo.dir);
		const found = packageDirs(new Checkout(repo.dir, spy.fs), listing);
		expect([found.dirs, found.refused]).toEqual([["pkgs/a"], [{ rel: "solo", kind: "link" }]]);
		const through = (rel: string): boolean => rel === "solo" || rel.startsWith("solo/");
		expect([spy.readdirs.filter(through), spy.opens.filter(through)]).toEqual([[], []]);
	});

	it("the same test in a copy without the refusal of a literal entry that isn't a folder", async () => {
		const repo = fixture({ "elsewhere/package.json": "{}\n" });
		repo.link("solo", "elsewhere", "junction");
		expect(await dirs(repo)).toEqual({ dirs: ["pkgs/a"], refused: ["solo: link"] });
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: '\t\t\telse if (kind !== "missing" && kind !== "file" && kind !== "hardlink") refuse(glob, kind);\n',
				to: "",
			},
		]);
		expect(await dirs(repo, copy)).toEqual({ dirs: ["pkgs/a"], refused: [] });
	});

	// The real file system, but a listing of each of `rels` fails as access denied.
	const unlisted = (repo: TempRepo, ...rels: string[]): FsOps => ({
		...nodeFs,
		readdir: (dir) => {
			if (rels.includes(path.relative(repo.dir, dir).split(path.sep).join("/"))) {
				throw Object.assign(new Error("injected failure"), { code: "EACCES" });
			}
			return nodeFs.readdir(dir);
		},
	});
	const unlistedTree = {
		"pkgs/x/package.json": '{ "name": "x" }\n',
		"solo/package.json": '{ "name": "solo" }\n',
	};

	// pnpm's search can't list such a folder either.
	it("refuses the manifest of a glob's child or a literal entry it can't list, as unreadable, and takes neither as a package folder", async () => {
		const repo = fixture(unlistedTree);
		expect(await dirs(repo, REAL, unlisted(repo, "pkgs/x", "solo"))).toEqual({
			dirs: ["pkgs/a"],
			refused: ["pkgs/x/package.json: unreadable", "solo/package.json: unreadable"],
		});
	});

	it("the same test in a copy that takes a folder's manifest only from its listing", async () => {
		const repo = fixture(unlistedTree);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'MANIFESTS.filter((name) => walked !== "dir" || spelled.has(name))',
				to: "MANIFESTS.filter((name) => spelled.has(name))",
			},
		]);
		expect(await dirs(repo, copy, unlisted(repo, "pkgs/x", "solo"))).toEqual({
			dirs: ["pkgs/a"],
			refused: [],
		});
	});

	it("refuses a workspace file it can't parse, or that isn't listed, and finds nothing past it", async () => {
		const bad = fixture({ "pnpm-workspace.yaml": "packages: [pkgs/*]\n" });
		expect(await dirs(bad)).toEqual({ dirs: [], refused: ["pnpm-workspace.yaml: unreadable"] });
		const loose = fixture();
		loose.git("rm", "-q", "--cached", "--", "pnpm-workspace.yaml");
		loose.ignore("pnpm-workspace.yaml");
		expect(await dirs(loose)).toEqual({ dirs: [], refused: ["pnpm-workspace.yaml: unlisted"] });
		const none = fixture();
		rmSync(path.join(none.dir, "pnpm-workspace.yaml"));
		expect(await dirs(none)).toEqual({ dirs: [], refused: [] });
	});

	it("counts the allowed root as a package by its name only", async () => {
		const root = `pkgs/zz-${word()}`;
		const repo = fixture({ [`${root}/package.json`]: "{}\n" });
		expect((await dirs(repo)).dirs).toEqual(["pkgs/a", scrub(root)]);
	});
});

describe("pnpm's inputs by name", () => {
	// What packageInputs refuses at the gate, by check, as "path: kind"; `runners` are the runner
	// configs' folders the gate gives.
	async function inputs(
		repo: TempRepo,
		lib: Library = REAL,
		entry: "gate" | "preinstall" = "gate",
		runners: readonly string[] = [],
	): Promise<Record<string, string[]>> {
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const checkout = new lib.Checkout(repo.dir);
		const { dirs } = lib.packageDirs(checkout, listing);
		const found = lib.packageInputs(checkout, lib.regularListed(listing), { dirs, runners }, entry);
		return Object.fromEntries(
			[...found].map(([check, items]) => [check, items.map(({ rel, kind }) => `${rel}: ${kind}`)]),
		);
	}

	it("gives the root, each package folder and each folder between, once each", () => {
		expect(pnpmFolders(["pkgs/a", "pkgs/b", "x/y/z"])).toEqual([
			"",
			"pkgs",
			"pkgs/a",
			"pkgs/b",
			"x",
			"x/y",
			"x/y/z",
		]);
		expect(pnpmFolders([])).toEqual([""]);
	});

	it("lets a package folder's pnpm-workspace.yml through only in a copy whose row matches the exact name", async () => {
		const repo = fixture({ "pkgs/a/pnpm-workspace.yml": "packages: []\n" });
		expect((await inputs(repo))["workspace-files"]).toEqual(["pkgs/a/pnpm-workspace.yml: file"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name.startsWith("pnpm-workspace"),',
				to: 'name: (name) => name === "pnpm-workspace.yaml",',
			},
		]);
		expect((await inputs(repo, copy))["workspace-files"]).toEqual([]);
	});

	// Windows and macOS open PNPM-Workspace.yaml for pnpm-workspace.yaml; Linux doesn't.
	it("refuses PNPM-Workspace.yaml in a package folder on every platform, which Windows and macOS open by the exact name and Linux doesn't", async () => {
		const repo = fixture({ "pkgs/a/PNPM-Workspace.yaml": "packages: []\n" });
		const kind = new Checkout(repo.dir).kindOf("pkgs/a/pnpm-workspace.yaml");
		expect(kind).toBe(foldsCase ? "file" : "missing");
		expect((await inputs(repo))["workspace-files"]).toEqual(["pkgs/a/PNPM-Workspace.yaml: file"]);
	});

	it("refuses every entry whose name starts with .pnpmfile. in any case and of any kind, in the root, a package folder and a folder above one", async () => {
		const repo = fixture({
			".pnpmfile.cjs.js": "",
			".PNPMFILE.MJS": "",
			"pkgs/.pnpmfile.cjs.node": "",
			"pkgs/a/.pnpmfile.cjs.json": "{}",
			"pkgs/a/.pnpmfile.cjs/x": "",
		});
		expect((await inputs(repo)).pnpmfile).toEqual([
			".PNPMFILE.MJS: file",
			".pnpmfile.cjs.js: file",
			"pkgs/.pnpmfile.cjs.node: file",
			"pkgs/a/.pnpmfile.cjs: dir",
			"pkgs/a/.pnpmfile.cjs.json: file",
		]);
	});

	it("lets .pnpmfile.cjs.js through only in a copy whose row matches the two exact names", async () => {
		const repo = fixture({ ".pnpmfile.cjs.js": "" });
		expect((await inputs(repo)).pnpmfile).toEqual([".pnpmfile.cjs.js: file"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name.startsWith(".pnpmfile."),',
				to: 'name: (name) => name === ".pnpmfile.cjs" || name === ".pnpmfile.mjs",',
			},
		]);
		expect((await inputs(repo, copy)).pnpmfile).toEqual([]);
	});

	// Windows and macOS open .PNPMFILE.CJS for .pnpmfile.cjs; Linux doesn't.
	it(".PNPMFILE.CJS is refused on every platform; Windows and macOS would load it by name", async () => {
		const repo = fixture({ ".PNPMFILE.CJS": "module.exports = {};\n" });
		expect(new Checkout(repo.dir).kindOf(".pnpmfile.cjs")).toBe(foldsCase ? "file" : "missing");
		expect((await inputs(repo)).pnpmfile).toEqual([".PNPMFILE.CJS: file"]);
	});

	it("lets pkgs/.npmrc through only in a copy whose row leaves out the folders between", async () => {
		const repo = fixture({ "pkgs/.npmrc": "x\n" });
		expect((await inputs(repo)).npmrc).toEqual(["pkgs/.npmrc: file"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name === ".npmrc",\n\t\tfolders: EVERY,',
				to: 'name: (name) => name === ".npmrc",\n\t\tfolders: ["root", "packages"],',
			},
		]);
		expect((await inputs(repo, copy)).npmrc).toEqual([]);
	});

	// Windows and macOS open .NPMRC for .npmrc; Linux doesn't.
	it("refuses .NPMRC in a package folder on every platform", async () => {
		const repo = fixture({ "pkgs/a/.NPMRC": "x\n" });
		expect(new Checkout(repo.dir).kindOf("pkgs/a/.npmrc")).toBe(foldsCase ? "file" : "missing");
		expect((await inputs(repo)).npmrc).toEqual(["pkgs/a/.NPMRC: file"]);
	});

	it("passes a listed turbo.json in the root and each package folder", async () => {
		const tasks = '{ "tasks": { "test": {} } }\n';
		const repo = fixture({
			"turbo.json": tasks,
			"pkgs/a/turbo.json": '{ "extends": ["//"] }\n',
			"solo/package.json": '{ "name": "solo" }\n',
			"solo/turbo.json": '{ "extends": ["//"] }\n',
		});
		expect((await inputs(repo))["turbo-configs"]).toEqual([]);
	});

	// Windows and macOS open Turbo.JSON for turbo.json; Linux doesn't.
	it("refuses an unlisted Turbo.JSON on every platform; Windows and macOS would read it", async () => {
		const repo = fixture();
		repo.ignore("Turbo.JSON");
		repo.write("pkgs/a/Turbo.JSON", "{}\n");
		expect(new Checkout(repo.dir).kindOf("pkgs/a/turbo.json")).toBe(foldsCase ? "file" : "missing");
		expect((await inputs(repo))["turbo-configs"]).toEqual(["pkgs/a/Turbo.JSON: unlisted"]);
	});

	it("passes a listed package tsconfig.json and Biome config", async () => {
		const repo = fixture({
			"biome.json": "{}\n",
			"pkgs/biome.json": '{ "root": false }\n',
			"pkgs/a/tsconfig.json": "{}\n",
			"pkgs/a/jsconfig.json": "{}\n",
			"pkgs/a/.biome.jsonc": '{ "root": false }\n',
		});
		for (const entry of ["gate", "preinstall"] as const) {
			expect([entry, (await inputs(repo, REAL, entry))["tool-configs"]]).toEqual([entry, []]);
		}
	});

	// The gate leaves a package folder's Biome config to scan-vitest's walk, which also covers the
	// folders below it.
	it("holds a package folder's Biome config only at the pre-install check, which the gate leaves to scan-vitest", async () => {
		const repo = fixture();
		repo.ignore("biome.json");
		repo.write("pkgs/a/biome.json", "{}\n");
		expect((await inputs(repo, REAL, "gate"))["tool-configs"]).toEqual([]);
		expect((await inputs(repo, REAL, "preinstall"))["tool-configs"]).toEqual([
			"pkgs/a/biome.json: unlisted",
		]);
	});

	// The gate leaves the root's Biome configs to biome-root, which holds each by its name and content.
	it("holds a root Biome config only at the pre-install check, which the gate leaves to biome-root", async () => {
		const repo = fixture();
		repo.ignore("/.biome.json");
		repo.write(".biome.json", "{}\n");
		expect((await inputs(repo, REAL, "gate"))["tool-configs"]).toEqual([]);
		expect((await inputs(repo, REAL, "preinstall"))["tool-configs"]).toEqual([
			".biome.json: unlisted",
		]);
	});

	it("lets a tracked postcss.config.mjs through only in a copy whose PostCSS row is held listed", async () => {
		const repo = fixture({ "pkgs/a/postcss.config.mjs": "export default {};\n" });
		expect((await inputs(repo))["tool-configs"]).toEqual(["pkgs/a/postcss.config.mjs: file"]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: POSTCSS_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,\n\t\thold: "refuse",',
				to: 'name: POSTCSS_CONFIG,\n\t\tfolders: EVERY_AND_RUNNERS,\n\t\thold: "listed",',
			},
		]);
		expect((await inputs(repo, copy))["tool-configs"]).toEqual([]);
	});

	// Babel's names, which a Vite plugin running Babel reads options from, and browserslist's, from
	// which a plugin reads targets: each in the root, a folder above a package folder and a package
	// folder.
	const BABEL = [
		"babel.config.json",
		"babel.config.cjs",
		".babelrc",
		".babelrc.mjs",
		".babelignore",
		".browserslistrc",
		"browserslist",
	];
	const BABEL_FOLDERS = ["", "pkgs", "pkgs/a"];
	const babelIn = (dirs: readonly string[]): Record<string, string> =>
		Object.fromEntries(
			dirs.flatMap((dir) => BABEL.map((name) => [dir === "" ? name : `${dir}/${name}`, "{}\n"])),
		);
	const babelFiles = Object.keys(babelIn(BABEL_FOLDERS)).toSorted();

	it("refuses every Babel and browserslist config name, listed or not, in the root, a folder above a package folder and a package folder, at the gate and in the pre-install check", async () => {
		const repo = fixture(babelIn(BABEL_FOLDERS));
		for (const entry of ["gate", "preinstall"] as const) {
			expect([entry, (await inputs(repo, REAL, entry))["tool-configs"]]).toEqual([
				entry,
				babelFiles.map((rel) => `${rel}: file`),
			]);
		}
	});

	// Windows and macOS open .BabelRC for .babelrc; Linux doesn't.
	it("refuses a Babel or browserslist config spelled in another case, ignored, untracked or a folder, on every platform", async () => {
		const repo = fixture();
		repo.ignore("Babel.Config.MJS", ".BabelRC/");
		repo.write("Babel.Config.MJS", "export default {};\n");
		repo.write("pkgs/BROWSERSLIST", "defaults\n");
		repo.write("pkgs/a/.BabelRC/x", "x\n");
		expect(new Checkout(repo.dir).kindOf("pkgs/browserslist")).toBe(foldsCase ? "file" : "missing");
		for (const entry of ["gate", "preinstall"] as const) {
			expect([entry, (await inputs(repo, REAL, entry))["tool-configs"]]).toEqual([
				entry,
				["Babel.Config.MJS: file", "pkgs/BROWSERSLIST: file", "pkgs/a/.BabelRC: dir"],
			]);
		}
	});

	it("lets each Babel and browserslist name through only in a copy that drops it, and each folder only in a copy whose row leaves it out", async () => {
		const repo = fixture(babelIn(BABEL_FOLDERS));
		const names: readonly (readonly [string, readonly string[]])[] = [
			['name.startsWith("babel.config.")', ["babel.config.json", "babel.config.cjs"]],
			['name.startsWith(".babelrc")', [".babelrc", ".babelrc.mjs"]],
			['name === ".babelignore"', [".babelignore"]],
			['name === ".browserslistrc"', [".browserslistrc"]],
			['name === "browserslist"', ["browserslist"]],
		];
		for (const [from, dropped] of names) {
			const copy = await copyWith([{ file: "tools/verify/lib/listing.ts", from, to: "false" }]);
			const kept = babelFiles.filter((rel) => !dropped.includes(path.posix.basename(rel)));
			expect([from, (await inputs(repo, copy))["tool-configs"]]).toEqual([
				from,
				kept.map((rel) => `${rel}: file`),
			]);
		}
		const row = "name: BABEL_CONFIG,\n\t\tfolders: ";
		for (const [place, dir] of [
			["root", ""],
			["between", "pkgs"],
			["packages", "pkgs/a"],
		] as const) {
			const folders = ["root", "between", "packages", "runners"].filter((item) => item !== place);
			const copy = await copyWith([
				{
					file: "tools/verify/lib/listing.ts",
					from: `${row}EVERY_AND_RUNNERS,`,
					to: `${row}${JSON.stringify(folders)},`,
				},
			]);
			const kept = babelFiles.filter((rel) => path.posix.dirname(rel) !== (dir || "."));
			expect([place, (await inputs(repo, copy))["tool-configs"]]).toEqual([
				place,
				kept.map((rel) => `${rel}: file`),
			]);
		}
	});

	// Babel's root may be Vite's, beside a runner config, and the .babelrc and browserslist searches go
	// on up from a module there.
	const RUNNER_FOLDERS = ["tools", "tools/e2e"];
	const besideRunner = {
		"tools/e2e/vitest.config.ts": "export default {};\n",
		...babelIn(RUNNER_FOLDERS),
	};
	const runnerFiles = Object.keys(babelIn(RUNNER_FOLDERS)).toSorted();

	it("refuses every Babel and browserslist config name beside a runner config outside the package folders and in each folder above it, at the gate, which alone gives runner configs", async () => {
		const repo = fixture(besideRunner);
		expect((await inputs(repo, REAL, "gate", ["tools/e2e"]))["tool-configs"]).toEqual(
			runnerFiles.map((rel) => `${rel}: file`),
		);
		expect((await inputs(repo, REAL, "preinstall"))["tool-configs"]).toEqual([]);
	});

	it("lets them through in a copy whose Babel row leaves the runner configs' folders out, and the folders above one in a copy that takes no folder above a runner config", async () => {
		const repo = fixture(besideRunner);
		const row = "name: BABEL_CONFIG,\n\t\tfolders: ";
		const none = await copyWith([
			{ file: "tools/verify/lib/listing.ts", from: `${row}EVERY_AND_RUNNERS,`, to: `${row}EVERY,` },
		]);
		expect((await inputs(repo, none, "gate", ["tools/e2e"]))["tool-configs"]).toEqual([]);
		const own = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: "runners: pnpmFolders(places.runners ?? []).filter(",
				to: "runners: (places.runners ?? []).filter(",
			},
		]);
		expect((await inputs(repo, own, "gate", ["tools/e2e"]))["tool-configs"]).toEqual(
			runnerFiles.filter((rel) => rel.startsWith("tools/e2e/")).map((rel) => `${rel}: file`),
		);
	});

	// Windows and macOS open TSConfig.json for tsconfig.json; Linux doesn't.
	it("refuses an unlisted TSConfig.json in a package folder on every platform", async () => {
		const repo = fixture();
		repo.ignore("TSConfig.json");
		repo.write("pkgs/a/TSConfig.json", "{}\n");
		const kind = new Checkout(repo.dir).kindOf("pkgs/a/tsconfig.json");
		expect(kind).toBe(foldsCase ? "file" : "missing");
		for (const entry of ["gate", "preinstall"] as const) {
			expect([entry, (await inputs(repo, REAL, entry))["tool-configs"]]).toEqual([
				entry,
				["pkgs/a/TSConfig.json: unlisted"],
			]);
		}
	});

	it("takes Vite's .env names, whatever the mode, and no other name", () => {
		const rows = PACKAGE_INPUTS.filter((input) => input.name(".env"));
		const loaded = [
			".env",
			".env.local",
			".env.test",
			".env.production.local",
			".env.live.example",
		];
		const other = [".env.", ".envrc", "env.local", ".environment", "x.env"];
		expect(rows.map((input) => [input.check, input.entries, input.hold])).toEqual([
			["tool-configs", "gate", "refuse"],
		]);
		expect(loaded.filter((name) => !rows[0]?.name(name))).toEqual([]);
		expect(other.filter((name) => rows[0]?.name(name))).toEqual([]);
	});

	// postcss-load-config 6.0.1's searchPlaces after package.json, as vite 8.3.4 bundles it, and the
	// .env names vite 8.3.4's loadEnv reads for a mode.
	const POSTCSS_SEARCHED = [
		".postcssrc",
		...["json", "yaml", "yml", "ts", "cts", "mts", "js", "cjs", "mjs"].map(
			(ext) => `.postcssrc.${ext}`,
		),
		...["ts", "cts", "mts", "js", "cjs", "mjs"].map((ext) => `postcss.config.${ext}`),
	];
	const ENV_READ = [".env", ".env.local", ".env.test", ".env.test.local"];

	it("takes every name postcss-load-config searches below the root and each .env name Vite reads, at any depth, the root's .env files among them, in any case and in a spelling anyCase folds, any other PostCSS extension as the rows do, and no root PostCSS config or other name", () => {
		const names = [...POSTCSS_SEARCHED, ...ENV_READ];
		const nested = names.flatMap((name) => [`e2e/${name}`, `a/b/c/${name}`]);
		const cased = names.flatMap((name) => [
			`x/${name.toUpperCase()}`,
			`y/${name.slice(0, 2).toUpperCase()}${name.slice(2)}`,
		]);
		const folded = [
			`x/.po${String.fromCharCode(0x17f)}tcssrc.json`,
			`x/postcss.conf${String.fromCharCode(0x131)}g.mjs`,
		];
		const more = ["x/.postcssrc.toml", "x/postcss.config.json"];
		const rootEnv = [...ENV_READ, ".env.live.example", ".ENV.Local"];
		const taken = [...nested, ...cased, ...folded, ...more, ...rootEnv];
		const rootPostcss = [...POSTCSS_SEARCHED, "POSTCSS.CONFIG.JS"];
		const other = [
			...[".env.", ".envrc", "env.local", ".environment", "x.env"],
			...[".postcss", "postcssrc", "postcss.config", "postcss-config.js", "x.postcssrc"],
		];
		const nowhere = [...other, ...other.map((name) => `x/${name}`)];
		expect(viteFiles([...taken, ...rootPostcss, ...nowhere])).toEqual(taken);
	});

	// The root's .env.live.example is the one .env file in the root the gate passes, and only at the
	// sha256 REVIEWED_ENV holds, which must be this repository's own.
	it("names the root's .env.live.example as the one reviewed .env file, at the sha256 of this repository's own", () => {
		expect(REVIEWED_ENV.name).toBe(".env.live.example");
		const own = readFileSync(path.join(ownRepo, ".env.live.example"));
		expect(createHash("sha256").update(own).digest("hex")).toBe(REVIEWED_ENV.sha256);
	});

	// A mode with a slash has Vite read a file inside a folder of an .env file's name, or of .env.
	// for a mode that starts with one.
	it("takes each folder of an .env name or named .env. that holds a listed path once, at any depth, in the root too and in any case, and no other folder or file", () => {
		const paths = [
			".env.x/vars",
			"e2e/.env/vars",
			"e2e/.env/more",
			"docs/upper/.ENV.LOCAL/vars",
			"a/b/.env.test/c/vars",
			"a/b/.env.test/c/.env.d/vars",
			"x/.env.local",
			"x/.env./vars",
			"y/.ENV./vars",
			"x/.envrc/vars",
			"x/env.local/vars",
			"x/a.env/vars",
		];
		expect(envFolders(paths)).toEqual([
			".env.x",
			"e2e/.env",
			"docs/upper/.ENV.LOCAL",
			"a/b/.env.test",
			"a/b/.env.test/c/.env.d",
			"x/.env.",
			"y/.ENV.",
		]);
	});

	it("takes node_modules alone, in the folders between and the runner configs' folders, at the gate and in the pre-install check", () => {
		const rows = PACKAGE_INPUTS.filter((input) => input.name("node_modules"));
		expect(rows.map((input) => [input.check, input.entries, input.hold, input.folders])).toEqual([
			["tool-configs", "both", "refuse", ["between", "runners"]],
		]);
		const other = ["node_modules.bak", ".node_modules", "node_module", "my_node_modules"];
		expect(other.filter((name) => rows[0]?.name(name))).toEqual([]);
	});

	// pnpm makes node_modules in the root and each package folder; Windows and macOS open NODE_MODULES
	// for node_modules.
	it("refuses a node_modules entry in a folder between in any case, and leaves the root's and a package folder's own alone, in both checks", async () => {
		const repo = fixture();
		repo.ignore("node_modules/", "NODE_MODULES/");
		for (const file of ["node_modules/x/index.js", "pkgs/a/node_modules/x/index.js"]) {
			repo.write(file, "x\n");
		}
		repo.write("pkgs/NODE_MODULES/x/index.js", "x\n");
		for (const entry of ["gate", "preinstall"] as const) {
			expect([entry, (await inputs(repo, REAL, entry))["tool-configs"]]).toEqual([
				entry,
				["pkgs/NODE_MODULES: dir"],
			]);
		}
	});

	it("lets pkgs/a/.env.local through only in a copy without the env row", async () => {
		const repo = fixture();
		repo.ignore(".env.local");
		repo.write("pkgs/a/.env.local", "X=1\n");
		expect((await inputs(repo))["tool-configs"]).toEqual(["pkgs/a/.env.local: file"]);
		const row = [
			"\trow({",
			'\t\tcheck: "tool-configs",',
			"\t\tname: ENV_FILE,",
			"\t\tfolders: BELOW_ROOT,",
			'\t\thold: "refuse",',
			'\t\tentries: "gate",',
			"\t}),",
			"",
		].join("\n");
		const copy = await copyWith([{ file: "tools/verify/lib/listing.ts", from: row, to: "" }]);
		expect((await inputs(repo, copy))["tool-configs"]).toEqual([]);
	});

	// Windows and macOS open .ENV.Local for .env.local; Linux doesn't.
	it("refuses .ENV.Local on every platform", async () => {
		const repo = fixture();
		repo.ignore(".ENV.Local");
		repo.write("pkgs/a/.ENV.Local", "X=1\n");
		const kind = new Checkout(repo.dir).kindOf("pkgs/a/.env.local");
		expect(kind).toBe(foldsCase ? "file" : "missing");
		expect((await inputs(repo))["tool-configs"]).toEqual(["pkgs/a/.ENV.Local: file"]);
	});

	it("refuses .env files beside each runner config the gate gives, leaving the root's alone, at the gate only", async () => {
		const repo = fixture({ "tools/x/vite.config.ts": "export default {};\n" });
		repo.ignore(".env", ".env.live");
		for (const file of [".env", ".env.live", "tools/x/.env"]) repo.write(file, "X=1\n");
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const checkout = new Checkout(repo.dir);
		const listed = regularListed(listing);
		const places = { dirs: packageDirs(checkout, listing).dirs, runners: ["", "tools/x"] };
		expect(packageInputs(checkout, listed, places, "gate").get("tool-configs")).toEqual([
			{ rel: "tools/x/.env", kind: "file" },
		]);
		expect(packageInputs(checkout, listed, places, "preinstall").get("tool-configs")).toEqual([]);
	});

	// scan-vitest's walk covers the files of a runner config's folder in or below a package folder.
	it("leaves a runner config's folder in or below a package folder to scan-vitest", async () => {
		const repo = fixture({
			"pkgs/a/host/vite.config.ts": "export default {};\n",
			"tools/x/vite.config.ts": "export default {};\n",
		});
		repo.ignore(".env");
		for (const file of ["pkgs/a/host/.env", "tools/x/.env"]) repo.write(file, "X=1\n");
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const checkout = new Checkout(repo.dir);
		const { dirs } = packageDirs(checkout, listing);
		const places = { dirs, runners: ["pkgs/a", "pkgs/a/host", "tools/x"] };
		const found = packageInputs(checkout, regularListed(listing), places, "gate");
		expect(found.get("tool-configs")).toEqual([{ rel: "tools/x/.env", kind: "file" }]);
	});

	// A tool asks a folder for .npmrc by name: a package folder that is a link answers as one.
	it("refuses the .npmrc a package folder that is a junction would give, by its kind", async () => {
		const repo = fixture({ "elsewhere/.npmrc": "x\n" });
		repo.link("pkgs/j", "elsewhere", "junction");
		const { listing } = await list(repo);
		if (listing === null) throw new Error("no listing");
		const checkout = new Checkout(repo.dir);
		const found = packageInputs(
			checkout,
			regularListed(listing),
			{ dirs: ["pkgs/a", "pkgs/j"] },
			"gate",
		);
		expect(found.get("npmrc")).toEqual([{ rel: "pkgs/j/.npmrc", kind: "link" }]);
	});

	// A row held "listed" passes a listed regular file, and refuses an unlisted one as unlisted and
	// anything else by its kind.
	it("in a copy whose workspace-files row is held listed, passes a listed regular one and refuses the rest", async () => {
		const repo = fixture({ "pkgs/a/pnpm-workspace.yaml": "packages: []\n" });
		repo.ignore("pnpm-workspace.yml", "pnpm-workspace-d/");
		repo.write("pkgs/a/pnpm-workspace.yml", "packages: []\n");
		repo.write("pkgs/a/pnpm-workspace-d/x", "x");
		expect((await inputs(repo))["workspace-files"]).toEqual([
			"pkgs/a/pnpm-workspace-d: dir",
			"pkgs/a/pnpm-workspace.yaml: file",
			"pkgs/a/pnpm-workspace.yml: file",
		]);
		const copy = await copyWith([
			{
				file: "tools/verify/lib/listing.ts",
				from: 'name: (name) => name.startsWith("pnpm-workspace"),\n\t\tfolders: EVERY,\n\t\thold: "refuse",',
				to: 'name: (name) => name.startsWith("pnpm-workspace"),\n\t\tfolders: EVERY,\n\t\thold: "listed",',
			},
		]);
		expect((await inputs(repo, copy))["workspace-files"]).toEqual([
			"pkgs/a/pnpm-workspace-d: dir",
			"pkgs/a/pnpm-workspace.yml: unlisted",
		]);
	});
});

describe("lockfileProblems", () => {
	const HEADER = [
		"lockfileVersion: '9.0'",
		"",
		"settings:",
		"  autoInstallPeers: true",
		"  excludeLinksFromLockfile: false",
		"",
	];
	// A lockfile shaped like the repository's: the root importer, a package linking another under its
	// own name, and each key pnpm writes for a registry package once.
	const IMPORTERS = [
		"importers:",
		"",
		"  .:",
		"    devDependencies:",
		"      '@x/a':",
		"        specifier: workspace:*",
		"        version: link:pkgs/a",
		"      turbo:",
		"        specifier: 2.11.8",
		"        version: 2.11.8",
		"      vite:",
		"        specifier: 8.3.4",
		"        version: 8.3.4(@types/node@26.6.5)(yaml@2.9.1)",
		"",
		"  pkgs/a:",
		"    dependencies:",
		"      '@x/b':",
		"        specifier: workspace:*",
		"        version: link:../b",
		"    optionalDependencies:",
		"      fsevents:",
		"        specifier: ^2.3.3",
		"        version: 2.3.3",
		"",
		"  pkgs/b: {}",
		"",
	];
	const PACKAGES = [
		"packages:",
		"",
		"  '@types/node@26.6.5':",
		"    resolution: {integrity: sha512-AbC+/x0=}",
		"",
		"  fsevents@2.3.3:",
		"    resolution: {integrity: sha512-XyZ==}",
		"    engines: {node: ^8.16.0 || >=11.0.0, npm: '>=6'}",
		"    cpu: [x64, arm64]",
		"    os: [darwin, '!win32']",
		"    libc: [glibc]",
		"    deprecated: no longer maintained",
		"    bundledDependencies: [x]",
		"",
		"  vite@8.3.4:",
		"    resolution: {integrity: sha512-Qx0=}",
		"    engines: {node: '>=20.19.0'}",
		"    hasBin: true",
		"    peerDependencies:",
		"      '@types/node': ^20.19.0 || >=22.12.0",
		"      yaml: '*'",
		"    peerDependenciesMeta:",
		"      '@types/node':",
		"        optional: true",
		"",
		"  yaml@2.9.1:",
		"    resolution: {integrity: sha512-Y0==}",
		"",
	];
	const SNAPSHOTS = [
		"snapshots:",
		"",
		"  '@types/node@26.6.5': {}",
		"",
		"  fsevents@2.3.3:",
		"    optional: true",
		"",
		"  vite@8.3.4(@types/node@26.6.5)(yaml@2.9.1):",
		"    dependencies:",
		"      yaml: 2.9.1",
		"    optionalDependencies:",
		"      '@types/node': 26.6.5",
		"      fsevents: 2.3.3",
		"    transitivePeerDependencies:",
		"      - supports-color",
		"      - '@types/x'",
		"",
		"  yaml@2.9.1: {}",
		"",
	];
	const FOLDERS = [
		{ dir: "pkgs/a", name: "@x/a" },
		{ dir: "pkgs/b", name: "@x/b" },
		{ dir: "pkgs/lib", name: "@x/lib" },
		{ dir: "pkgs/held", name: null },
		{ dir: "pkgs/turbo", name: "turbo" },
	];
	const MARK = " <refused>";
	// The line numbers `lines` mark with MARK, and the lockfile with the marks cut.
	const marked = (lines: readonly string[]): { text: string; refused: number[] } => ({
		text: lines.map((line) => line.replace(MARK, "")).join("\n"),
		refused: lines.flatMap((line, at) => (line.endsWith(MARK) ? [at + 1] : [])),
	});
	// Each row: the base lockfile with one part replaced, marking the lines it must refuse.
	const ROWS: readonly (readonly [string, readonly string[]])[] = [
		[
			"a link outside the checkout",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				"      x:",
				"        specifier: link:../../../outside",
				`        version: link:../../../outside${MARK}`,
			],
		],
		[
			"a link to a folder that isn't a workspace package",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				"      x:",
				"        specifier: link:../../vendor/x",
				`        version: link:../../vendor/x${MARK}`,
			],
		],
		[
			"a link under another name than its target's",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				"      '@x/alias':",
				"        specifier: workspace:*",
				`        version: link:../lib${MARK}`,
			],
		],
		// pnpm resolves a link from its importer's folder, so one that starts with a slash is an
		// absolute path, outside the checkout, whatever folder its tail names.
		[
			"an absolute link",
			[
				...HEADER,
				"importers:",
				"  .:",
				"    dependencies:",
				"      '@x/b':",
				"        specifier: workspace:*",
				`        version: link:/pkgs/b${MARK}`,
			],
		],
		[
			"a link to a package without a name",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				"      x:",
				"        specifier: workspace:*",
				`        version: link:../held${MARK}`,
			],
		],
		[
			"a version in another form",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				"      x:",
				"        specifier: file:../x",
				`        version: file:../x${MARK}`,
				"      y:",
				"        specifier: npm:z@1.0.0",
				`        version: z@1.0.0${MARK}`,
			],
		],
		[
			"an importer that isn't a package folder",
			[
				...HEADER,
				"importers:",
				`  vendor/x:${MARK}`,
				"    dependencies:",
				"      x:",
				"        specifier: 1.0.0",
				"        version: 1.0.0",
			],
		],
		[
			"an importer key pnpm doesn't write for a registry package",
			[...HEADER, "importers:", "  pkgs/b:", `    publishDirectory: dist${MARK}`],
		],
		[
			"a resolution but an integrity",
			[
				...HEADER,
				"packages:",
				"  x@1.0.0:",
				`    resolution: {tarball: file:x.tgz}${MARK}`,
				"  y@1.0.0:",
				`    resolution: {directory: ../x, type: directory}${MARK}`,
			],
		],
		[
			"a package key pnpm doesn't write for a registry package",
			[
				...HEADER,
				"packages:",
				"  x@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				`    requiresBuild: true${MARK}`,
			],
		],
		[
			"a snapshot key pnpm doesn't write for a registry package",
			[...HEADER, "snapshots:", "  x@1.0.0:", `    patched: true${MARK}`],
		],
		// The launchers start turbo and Biome from the packages the root importer installs, which must be
		// the reviewed registry versions; another importer's are its own.
		[
			"a root importer's turbo or Biome at another version or from a workspace package",
			[
				...HEADER,
				"importers:",
				"  .:",
				"    devDependencies:",
				"      turbo:",
				"        specifier: 2.11.8",
				`        version: link:pkgs/turbo${MARK}`,
				"      '@biomejs/biome':",
				`        specifier: ^2.5.15${MARK}`,
				`        version: 2.5.16${MARK}`,
				"      Turbo:",
				`        specifier: 2.11.8${MARK}`,
				`        version: 2.11.8${MARK}`,
				"  pkgs/a:",
				"    dependencies:",
				"      turbo:",
				"        specifier: 2.11.9",
				"        version: 2.11.9",
			],
		],
		// A frozen install links the bins of each package the lockfile marks hasBin.
		[
			"a package with bins that isn't a reviewed one",
			[
				...HEADER,
				"packages:",
				"  fsevents@2.3.3:",
				"    resolution: {integrity: sha512-XyZ==}",
				`    hasBin: true${MARK}`,
				"  node@22.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				`    hasBin: true${MARK}`,
				"  vite@8.3.5:",
				"    resolution: {integrity: sha512-Qx0=}",
				`    hasBin: true${MARK}`,
				"  vite@8.3.4:",
				"    resolution: {integrity: sha512-Qx0=}",
				"    hasBin: true",
			],
		],
		// It also links the bins of each dependency's required peers, read from the peers' own manifests
		// whatever the lockfile marks; an optional peer's and a plain dependency's it doesn't.
		[
			"a required peer that isn't a reviewed one, marked hasBin or not",
			[
				...HEADER,
				"importers:",
				"  .:",
				"    devDependencies:",
				"      carrier:",
				"        specifier: 1.0.0",
				"        version: 1.0.0(lurker@1.0.0)(node@22.0.0)(rolldown@1.2.15)(vite@8.3.4(yaml@2.9.1))(zod@4.6.7)",
				"packages:",
				"  carrier@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				"    peerDependencies:",
				"      fakenode: '*'",
				"      lurker: 1.0.0",
				"      node: '*'",
				"      rolldown: '*'",
				"      vite: '*'",
				"      zod: ^4.0.0",
				"    peerDependenciesMeta:",
				"      fakenode:",
				"        optional: true",
				"  lurker@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				`    hasBin: true${MARK}`,
				"  node@22.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				"snapshots:",
				"  carrier@1.0.0(lurker@1.0.0)(node@22.0.0)(rolldown@1.2.15)(vite@8.3.4(yaml@2.9.1))(zod@4.6.7):",
				"    dependencies:",
				`      lurker: 1.0.0${MARK}`,
				`      node: 22.0.0${MARK}`,
				"      tslib: 2.8.1",
				"      vite: 8.3.4(yaml@2.9.1)",
				"      zod: 4.6.7",
				"    optionalDependencies:",
				"      fakenode: 1.0.0",
				`      rolldown: 1.2.15${MARK}`,
				"  node@22.0.0: {}",
			],
		],
		[
			"a setting it doesn't know",
			[
				"lockfileVersion: '9.0'",
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
				`  injectWorkspacePackages: true${MARK}`,
			],
		],
		[
			"a missing setting",
			["lockfileVersion: '9.0'", `settings:${MARK}`, "  autoInstallPeers: true"],
		],
		[
			"a section it doesn't know",
			[
				...HEADER,
				`patchedDependencies:${MARK}`,
				`  x@1.0.0: patches/x.patch${MARK}`,
				`catalogs:${MARK}`,
				`  default:${MARK}`,
				`    x: 1.0.0${MARK}`,
			],
		],
		[
			"another lockfile version",
			[
				`lockfileVersion: '6.0'${MARK}`,
				"settings:",
				"  autoInstallPeers: true",
				"  excludeLinksFromLockfile: false",
			],
		],
		[
			"a section written twice",
			[...HEADER, "importers:", "  .: {}", `importers:${MARK}`, "  pkgs/a: {}"],
		],
		[
			"a list item outside a snapshot's transitivePeerDependencies",
			[...HEADER, "importers:", "  pkgs/a:", "    dependencies:", `      - x${MARK}`],
		],
		[
			"a peerDependenciesMeta entry with an inline value",
			[
				...HEADER,
				"packages:",
				"  x@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				"    peerDependenciesMeta:",
				`      '@types/node': {optional: true}${MARK}`,
			],
		],
		[
			"a peerDependencies value that isn't a scalar",
			[
				...HEADER,
				"packages:",
				"  x@1.0.0:",
				"    resolution: {integrity: sha512-Qx0=}",
				"    peerDependencies:",
				`      '@types/node': {a: b}${MARK}`,
			],
		],
		[
			"a setting at another indent",
			[
				"lockfileVersion: '9.0'",
				`settings:${MARK}`,
				`    autoInstallPeers: true${MARK}`,
				"  excludeLinksFromLockfile: false",
			],
		],
		// A flow mapping holds on one line what nested lines would, a link or a tarball among them.
		[
			"the importers section as one flow mapping",
			[
				...HEADER,
				`importers: {pkgs/a: {dependencies: {x: {specifier: 'workspace:*', version: link:../../vendor/x}}}}${MARK}`,
			],
		],
		[
			"an importer as one flow mapping",
			[
				...HEADER,
				"importers:",
				`  pkgs/a: {dependencies: {x: {specifier: 'workspace:*', version: link:../../vendor/x}}}${MARK}`,
			],
		],
		[
			"an importer's dependencies as one flow mapping",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				`    dependencies: {x: {specifier: 'workspace:*', version: link:../../vendor/x}}${MARK}`,
			],
		],
		[
			"a dependency entry as one flow mapping holding a link: version",
			[
				...HEADER,
				"importers:",
				"  pkgs/a:",
				"    dependencies:",
				`      x: {specifier: 'workspace:*', version: link:../../vendor/x}${MARK}`,
			],
		],
		[
			"a package entry with an inline value holding a tarball resolution",
			[...HEADER, "packages:", `  x@1.0.0: {resolution: {tarball: 'file:vendor/x.tgz'}}${MARK}`],
		],
		[
			"a snapshot entry with an inline value",
			[...HEADER, "snapshots:", `  x@1.0.0: {dependencies: {y: link:vendor/x}}${MARK}`],
		],
		[
			"a snapshot's dependencies as one flow mapping",
			[...HEADER, "snapshots:", "  x@1.0.0:", `    dependencies: {y: link:vendor/x}${MARK}`],
		],
		[
			"a snapshot dependency whose version is link:",
			[...HEADER, "snapshots:", "  x@1.0.0:", "    dependencies:", `      y: link:vendor/x${MARK}`],
		],
	];

	it("follows an importer's link: into a workspace package folder of its own name, and passes registry versions, integrity resolutions and each key pnpm writes for a registry package", () => {
		const text = [...HEADER, ...IMPORTERS, ...PACKAGES, ...SNAPSHOTS].join("\n");
		expect(lockfileProblems(text, FOLDERS)).toEqual([]);
		// A package folder spelled in another case is the same folder where the platform folds case.
		const cased = FOLDERS.map((item) => ({ ...item, dir: item.dir.toUpperCase() }));
		expect(lockfileProblems(text, cased).length > 0).toBe(!foldsCase);
	});

	it("refuses a link outside the package folders or under another name, a resolution but an integrity, a version in another form, an importer that isn't a package folder, and a key, setting or section it doesn't know", () => {
		for (const [label, lines] of ROWS) {
			const { text, refused } = marked(lines);
			expect([label, refused.length > 0]).toEqual([label, true]);
			expect([label, lockfileProblems(text, FOLDERS)]).toEqual([label, refused]);
		}
	});

	it("passes a link to a package without a known name only as a pinned file allows it: from its importer, under dependencies, as workspace:*, by its name and to its folder", () => {
		const links = [{ importer: "pkgs/a", name: "@x/held", link: "../held" }];
		const text = (importer: string, field: string, name: string, spec: string, link: string) =>
			[
				...HEADER,
				"importers:",
				`  ${importer}:`,
				`    ${field}:`,
				`      '${name}':`,
				`        specifier: ${spec}`,
				`        version: link:${link}`,
			].join("\n");
		const own = ["pkgs/a", "dependencies", "@x/held", "workspace:*", "../held"] as const;
		expect(lockfileProblems(text(...own), FOLDERS, links)).toEqual([]);
		expect(lockfileProblems(text(...own), FOLDERS)).toEqual([12]);
		for (const [at, other] of [
			[0, "pkgs/b"],
			[1, "devDependencies"],
			[1, "optionalDependencies"],
			[2, "@x/other"],
			[3, "workspace:^"],
			[3, "link:../held"],
			[4, "../lib"],
			[4, "./../held"],
		] as const) {
			const [importer, field, name, spec, link] = own.map((part, i) => (i === at ? other : part));
			const changed = text(importer ?? "", field ?? "", name ?? "", spec ?? "", link ?? "");
			expect([other, lockfileProblems(changed, FOLDERS, links)]).toEqual([other, [12]]);
		}
	});

	it("the alias and unknown-key rows in copies without the name comparison, or whose last branch accepts", async () => {
		const read = async (from: string, to: string): Promise<typeof lockfileProblems> => {
			const at = mutatedLibrary(copies, [{ file: "tools/verify/lib/listing.ts", from, to }]);
			const lib = (await import(
				at("tools/verify/lib/listing.ts")
			)) as typeof import("../lib/listing.ts");
			return lib.lockfileProblems;
		};
		const rows = new Map(ROWS);
		const alias = marked(rows.get("a link under another name than its target's") ?? []).text;
		const unknown = marked(
			rows.get("a package key pnpm doesn't write for a registry package") ?? [],
		).text;
		expect(lockfileProblems(alias, FOLDERS).length).toBe(1);
		expect(lockfileProblems(unknown, FOLDERS).length).toBe(1);
		const anyName = await read(
			'return folders.get(fold(parts.join("/")))?.name === name;',
			'return folders.has(fold(parts.join("/")));',
		);
		expect(anyName(alias, FOLDERS)).toEqual([]);
		const anyKey = await read(
			"field = known?.(value) ? key : null;",
			"field = known === undefined || known(value) ? key : null;",
		);
		expect(anyKey(unknown, FOLDERS)).toEqual([]);
	});

	it("the root importer's pins row in a copy whose pins give no version", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: "return name === tool ? version : null;",
				to: "return undefined;",
			},
		]);
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		const rows = new Map(ROWS);
		const label = "a root importer's turbo or Biome at another version or from a workspace package";
		const pins = marked(rows.get(label) ?? []).text;
		expect(lockfileProblems(pins, FOLDERS).length).toBe(5);
		expect(lib.lockfileProblems(pins, FOLDERS)).toEqual([]);
	});

	it("the bins row in a copy that takes every package marked hasBin as a reviewed one", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: '(key === "hasBin" && !REVIEWED_BINS.has(pkg ?? ""))',
				to: "false",
			},
		]);
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		const rows = new Map(ROWS);
		const bins = marked(rows.get("a package with bins that isn't a reviewed one") ?? []).text;
		expect(lockfileProblems(bins, FOLDERS).length).toBe(3);
		expect(lib.lockfileProblems(bins, FOLDERS)).toEqual([]);
	});

	it("holds every package the repository's own lockfile marks hasBin among the reviewed ones", () => {
		const own = readFileSync(path.join(ownRepo, "pnpm-lock.yaml"), "utf8").split(/\r?\n/);
		const start = own.indexOf("packages:");
		const end = own.indexOf("snapshots:");
		let key = "";
		const marks: string[] = [];
		for (const line of own.slice(start + 1, end)) {
			const named = /^ {2}(\S.*):$/.exec(line)?.[1];
			if (named !== undefined) key = named.replace(/^'(.*)'$/, "$1");
			else if (line === "    hasBin: true") marks.push(key);
		}
		expect([start > 0, end > start, marks.length > 0]).toEqual([true, true, true]);
		expect(marks.filter((name) => !REVIEWED_BINS.has(name))).toEqual([]);
	});

	it("the required peers row in a copy without the peer hold", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: "if (own?.has(name) && !REVIEWED_BINS.has(peer) && !REVIEWED_PEERS.has(peer)) {",
				to: "if (false) {",
			},
		]);
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		const rows = new Map(ROWS);
		const lines = rows.get("a required peer that isn't a reviewed one, marked hasBin or not") ?? [];
		const { text, refused } = marked(lines);
		const mark = `    hasBin: true${MARK}`;
		const bins = lines.flatMap((line, index) => (line === mark ? [index + 1] : []));
		expect([refused.length, bins.length]).toEqual([4, 1]);
		expect(lockfileProblems(text, FOLDERS)).toEqual(refused);
		expect(lib.lockfileProblems(text, FOLDERS)).toEqual(bins);
	});

	// The packages and snapshots sections of the repository's own lockfile, whose importers name
	// folders this test doesn't read.
	it("holds every required peer the repository's own lockfile installs among the reviewed ones", async () => {
		const own = readFileSync(path.join(ownRepo, "pnpm-lock.yaml"), "utf8").replaceAll("\r\n", "\n");
		const start = own.indexOf("\npackages:\n");
		expect([start > 0, own.indexOf("\nsnapshots:\n") > start]).toEqual([true, true]);
		const text = [...HEADER, own.slice(start + 1)].join("\n");
		expect(lockfileProblems(text, [])).toEqual([]);
		const at = mutatedLibrary(copies, [
			{ file: "tools/verify/lib/listing.ts", from: "!REVIEWED_PEERS.has(peer)", to: "true" },
		]);
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		expect(lib.lockfileProblems(text, []).length).toBeGreaterThan(0);
	});

	// pnpm may read a backslash or a colon in a link as a separator. A package folder may be spelled
	// with one on Linux, and its importer key, quoted, then names it, so the link's own test is the
	// only refusal left.
	const SEPARATED = [
		{ dir: "pkgs/a", name: "@x/a" },
		{ dir: "pkgs/x\\b", name: "@x/b" },
		{ dir: "pkgs/x:c", name: "@x/c" },
	];
	const separated = (name: string, link: string, key: string): string[] => [
		...HEADER,
		"importers:",
		"",
		"  pkgs/a:",
		"    dependencies:",
		`      '${name}':`,
		"        specifier: workspace:*",
		`        version: link:${link}${MARK}`,
		"",
		`  '${key}': {}`,
		"",
	];
	const SEPARATOR_ROWS: readonly (readonly [string, readonly string[]])[] = [
		["a link holding a backslash", separated("@x/b", "../x\\b", "pkgs/x\\b")],
		["a link holding a colon", separated("@x/c", "../x:c", "pkgs/x:c")],
	];

	it("refuses a link holding a backslash or a colon at its line, with its target's importer key quoted, whatever the platform", () => {
		for (const [label, lines] of SEPARATOR_ROWS) {
			const { text, refused } = marked(lines);
			expect([label, refused.length]).toEqual([label, 1]);
			expect([label, lockfileProblems(text, SEPARATED)]).toEqual([label, refused]);
		}
	});

	it("the same rows in a copy whose link test takes a backslash and a colon", async () => {
		const at = mutatedLibrary(copies, [
			{
				file: "tools/verify/lib/listing.ts",
				from: 'link === "" || /[\\\\:]/.test(link) || ',
				to: 'link === "" || ',
			},
		]);
		const lib = (await import(
			at("tools/verify/lib/listing.ts")
		)) as typeof import("../lib/listing.ts");
		for (const [label, lines] of SEPARATOR_ROWS) {
			expect([label, lib.lockfileProblems(marked(lines).text, SEPARATED)]).toEqual([label, []]);
		}
	});
});

describe("regularListed", () => {
	// A symlink git checked out as a plain file keeps its 120000 mode in the index, and a gitlink its
	// 160000: neither is a listed regular file, whatever the disk holds there.
	it("takes regular index entries and untracked files as listed, and no other index entry", () => {
		const listed = regularListed({
			root: "",
			entries: [
				{ path: "a.ts", mode: "100644" },
				{ path: "run.sh", mode: "100755" },
				{ path: "link.ts", mode: "120000" },
				{ path: "sub", mode: "160000" },
			],
			untracked: ["new.ts"],
		});
		const paths = ["a.ts", "run.sh", "new.ts", "link.ts", "sub", "other.ts"];
		expect(paths.map((rel) => [rel, listed(rel)])).toEqual([
			["a.ts", true],
			["run.sh", true],
			["new.ts", true],
			["link.ts", false],
			["sub", false],
			["other.ts", false],
		]);
	});
});

describe("workspaceGlobsOf", () => {
	it("parses what workspaceGlobs reads, and refuses what it refuses", () => {
		const repo = fixture();
		expect(workspaceGlobsOf("﻿packages:\n  - a/*\n  # note\n\n  - b \nother: 1\n")).toEqual([
			"a/*",
			"b",
		]);
		expect(workspaceGlobsOf("packages:\r\n  - a\r\n")).toEqual(["a"]);
		expect(workspaceGlobs(repo.dir)).toEqual(["pkgs/*", "solo"]);
		for (const text of [
			"",
			"packages:\n",
			"packages:\n  - a\npackages:\n  - b\n",
			"packages:\n  - 'a'\n",
			"packages:\r  - a\r",
		]) {
			expect(() => workspaceGlobsOf(text)).toThrow(
				"pnpm-workspace.yaml has no readable packages: list",
			);
		}
	});
});
