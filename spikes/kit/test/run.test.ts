import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
	OFF_NOTICE,
	reservedGlobs,
	reservedWord,
	withoutReservedTests,
} from "../../../reserved-tests.ts";
import { GATE_ROOT_ENV, START_STOP_LINE } from "../../../tools/verify/lib/bootstrap.ts";
import { machineGit, ownIgnores, shortAlias, word } from "../../../tools/verify/test/temp-repo.ts";
import { exec } from "../exec.ts";
import { freePorts } from "../ports.ts";
import { gitEnv, kitDir, repoRoot } from "../repo.ts";
import { aliasedCwd, CWD_REFUSED } from "../run.ts";
import { parseRunArgs, resolveTsc, resolveVitest } from "../runner.ts";

const win = process.platform === "win32";

// Runs of this checkout's own kit start as a gated launcher's would: the input gate has run.
const gated = { ...process.env, [GATE_ROOT_ENV]: realpathSync.native(repoRoot) };

describe("run.ts and runner.ts", () => {
	const run = (cwd: string, ...args: string[]) =>
		exec(process.execPath, [path.join(kitDir, "run.ts"), ...args], { cwd, env: gated });

	it("maps tier flags to vitest --mode, the same with or without pnpm's `--`", () => {
		expect(parseRunArgs([]).args).toEqual(["run"]);
		expect(parseRunArgs(["--device"]).args).toEqual(["run", "--mode", "device"]);
		const heavy = { tier: "heavy", strict: false, args: ["run", "--mode", "heavy", "-t", "x"] };
		expect(parseRunArgs(["--heavy", "--", "-t", "x"])).toEqual(heavy);
		expect(parseRunArgs(["--heavy", "-t", "x"])).toEqual(heavy);
		const strict = { tier: "heavy", strict: true, args: ["run", "--mode", "heavy"] };
		expect(parseRunArgs(["--heavy", "--", "--strict"])).toEqual(strict);
		expect(parseRunArgs(["--heavy", "--strict"])).toEqual(strict);
		expect(parseRunArgs(["--", "--heavy"])).toEqual({ ...strict, strict: false });
		expect(parseRunArgs(["--live", "--strict"])).toMatchObject({ tier: "live", strict: true });
	});

	it("refuses two tiers, a hand-written --mode, or a folder without a Vitest config", async () => {
		expect(() => parseRunArgs(["--heavy", "--live"])).toThrow("one tier at a time");
		expect(() => parseRunArgs(["--", "--mode=live"])).toThrow("not --mode");
		const bare = mkdtempSync(path.join(tmpdir(), "draftyak-kit-bare-"));
		try {
			const result = await exec(process.execPath, [path.join(kitDir, "run.ts"), "--live"], {
				cwd: bare,
				env: gated,
			});
			expect([result.code, result.stderr]).toEqual([
				2,
				expect.stringContaining("no vitest.config.ts"),
			]);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	// The Vitest arguments the kit's callers pass: the package scripts, spikes.yml's test files, the
	// live sessions' reporter and exclusions, the kit's own runs, the proof's --silent, the Gmail
	// spike's live tier test's reporter and the Messages API spike's live tier runs, each with a new
	// module cache folder as it gives one.
	it("passes the Vitest arguments the routes use", () => {
		const excludes = reservedGlobs.flatMap((glob) => ["--exclude", glob]);
		const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-kit-cache-")));
		try {
			const cache = (name: string): string[] => ["--fsModuleCachePath", path.join(base, name)];
			const followed: (readonly string[])[] = [
				["--heavy", "--", "test/a.heavy.test.ts", "test/b.heavy.test.ts"],
				["--live", "--reporter=default", ...excludes],
				["--heavy", "cases", "--configLoader", "native"],
				[
					"--heavy",
					"--strict",
					"--allowOnly",
					"solo",
					"skip-only.heavy.test.ts:2",
					"--configLoader",
					"native",
				],
				["--heavy", "--", "--strict", "skip-only", "--reporter=dot", "--configLoader", "native"],
				["--heavy", "--", "-t", "x"],
				["--silent"],
				["--exclude=x/**", "--configLoader=native"],
				["--live", "--reporter=verbose"],
				["--live", "--reporter=default", ...cache("vitest-cache-1")],
				["--live", "--strict", "--reporter=default", ...cache("vitest-cache-2")],
			];
			for (const argv of followed) {
				const plan = parseRunArgs(argv);
				const kit = ["--heavy", "--live", "--strict", "--"];
				const given = argv.filter((arg) => !kit.includes(arg));
				expect(plan.args.slice(plan.tier === "unit" ? 1 : 3)).toEqual(given);
			}
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	// Vitest loads back the modules a filled cache folder holds. Only a new or empty folder whose real
	// place is below the system temp folder passes, given as Node writes an absolute path, and the kit
	// stops at any other before Vitest starts.
	it("passes a module cache folder only when it is new or empty, below the system temp folder by its real path", async () => {
		const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-kit-cache-")));
		try {
			const passes = (dir: string): boolean => {
				try {
					return parseRunArgs([
						"--live",
						"--reporter=default",
						"--fsModuleCachePath",
						dir,
					]).args.includes(dir);
				} catch (error) {
					const said = "Vitest argument 2 isn't one the kit passes on\n";
					if (error instanceof Error && error.message.startsWith(said)) return false;
					throw error;
				}
			};
			const empty = path.join(base, "empty");
			mkdirSync(empty);
			const filled = path.join(base, "filled");
			mkdirSync(filled);
			writeFileSync(path.join(filled, "cached.js"), "");
			const file = path.join(base, "file");
			writeFileSync(file, "");
			const top = path.parse(base).root;
			const toTop = path.join(base, "to-top");
			symlinkSync(top, toTop, win ? "junction" : "dir");
			const gone = path.join(base, "gone");
			symlinkSync(path.join(base, "none"), gone, win ? "junction" : "dir");
			const fromHere = path.relative(process.cwd(), path.join(base, "new"));
			// The folder through its volume's device name, from the \\?\Volume{...}\ name mountvol
			// prints for its drive.
			const throughVolume = (dir: string): string => {
				const drive = path.parse(dir).root;
				const listed = spawnSync("mountvol", [drive.slice(0, 2), "/L"], {
					encoding: "utf8",
					windowsHide: true,
				});
				const name = /^\\\\\?\\(Volume\{[0-9A-Fa-f-]+\}\\)$/.exec(listed.stdout.trim())?.[1];
				if (name === undefined) throw new Error(`mountvol names no volume for ${drive}`);
				return `\\\\.\\${name}${path.relative(drive, dir)}`;
			};
			const rows: readonly (readonly [string, string, boolean])[] = [
				["a new folder", path.join(base, "new"), true],
				["a new folder two levels down", path.join(base, "a", "b"), true],
				["an empty folder", empty, true],
				["a filled folder", filled, false],
				["a file", file, false],
				["a relative path", "vitest-cache", false],
				["a relative path with ./", `.${path.sep}vitest-cache`, false],
				["a relative path with ../", `..${path.sep}vitest-cache`, false],
				...(path.isAbsolute(fromHere)
					? []
					: ([
							["a relative path to a new folder below the temp folder", fromHere, false],
						] as const)),
				["a new folder outside the temp folder", path.join(top, "no-such-cache"), false],
				["the temp folder itself", realpathSync.native(tmpdir()), false],
				[
					"a new folder below a link to a folder outside it",
					path.join(toTop, "no-such-cache"),
					false,
				],
				["a link to a missing folder", gone, false],
				["a trailing separator", `${path.join(base, "new")}${path.sep}`, false],
				["a .. on the way", [base, "x", "..", "new"].join(path.sep), false],
				...(win
					? ([
							["forward slashes", path.join(base, "new").replaceAll("\\", "/"), false],
							[
								"a path from the drive's root, with no drive",
								path.join(base, "new").slice(2),
								false,
							],
							[
								"a device path through the volume's name",
								throughVolume(path.join(base, "new")),
								false,
							],
							["a long path", `\\\\?\\${path.join(base, "new")}`, false],
						] as const)
					: ([
							[
								"backslashes, which Vitest reads as separators",
								path.join(base, "x\\..\\filled"),
								false,
							],
						] as const)),
			];
			for (const [label, dir, expected] of rows) {
				expect([label, passes(dir)]).toEqual([label, expected]);
			}
			expect(existsSync(path.join(base, "new"))).toBe(false);
			for (const argv of [
				["--live", "--fsModuleCachePath"],
				["--live", `--fsModuleCachePath=${path.join(base, "new")}`],
			]) {
				expect(() => parseRunArgs(argv), argv.join(" ")).toThrow(
					"Vitest argument 1 isn't one the kit passes on\n",
				);
			}
			const refused = await run(kitDir, "--heavy", "--fsModuleCachePath", filled);
			expect([refused.code, refused.stderr.split("\n")[0]]).toEqual([
				2,
				"run: Vitest argument 1 isn't one the kit passes on",
			]);
			expect(refused.stdout).not.toContain("RUN");
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	// What would load code the gate never checked (a config, root, setup file, pool, environment or
	// reporter), or change what a run is, and a value-taking option with no value or a flag as one.
	const unpinnedArgs: readonly (readonly string[])[] = [
		["--config", "../x.ts"],
		["--config=../x.ts"],
		["--root", ".."],
		["--dir", ".."],
		["--setupFiles", "x.ts"],
		["--globalSetup=x.ts"],
		["--reporter=./r.ts"],
		["--reporter", "default"],
		["--pool=./p.ts"],
		["--poolOptions.forks.execArgv=--require=x"],
		["--environment", "./e.ts"],
		["--coverage.enabled"],
		["--inspect-brk"],
		["--typecheck.only"],
		["--typecheck.tsconfig=../x.json"],
		["--project", "x"],
		["--exclude"],
		["--exclude", "--config"],
		["--exclude="],
		["--exclude=-x"],
		["-t"],
		["-h"],
		["--help"],
		["--configLoader", "runner"],
		["--update"],
		["--watch"],
		["--no-typecheck"],
		["--typecheck.enabled"],
		["--typecheck.only"],
		["--typecheck.build"],
		["--typecheck.checker=../x.js"],
		["--typecheck.tsconfig=../x.json"],
		["--typecheck.tsconfig", "../x.json"],
	];

	// What parseRunArgs throws for `argv`.
	const thrown = (argv: readonly string[]): string => {
		try {
			parseRunArgs(argv);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		throw new Error(`${argv.join(" ")} must be refused`);
	};

	// The refusal counts the argument's place and never prints it. The usage text it ends with holds
	// -t, inside --typecheck, and -h and --help, taken only alone, and no other refused argument, so
	// the message holds none of those.
	it("refuses a Vitest argument the kit doesn't pass, before Vitest starts", async () => {
		const usage = thrown(["--heavy", "--live"]).replace(/^one tier at a time\n/, "");
		const named = unpinnedArgs.map(([arg = ""]) => arg).filter((arg) => usage.includes(arg));
		expect(named).toEqual(["-t", "-h", "--help"]);
		for (const rest of unpinnedArgs) {
			const [arg = ""] = rest;
			for (const lead of [[], ["--heavy"], ["--heavy", "--", "x.heavy.test.ts"]]) {
				const place = lead.includes("x.heavy.test.ts") ? 2 : 1;
				const said = `Vitest argument ${place} isn't one the kit passes on\n`;
				expect(() => parseRunArgs([...lead, ...rest]), rest.join(" ")).toThrow(said);
				if (!named.includes(arg)) {
					expect(thrown([...lead, ...rest]), rest.join(" ")).not.toContain(arg);
				}
			}
		}
		const refused = await run(kitDir, "--heavy", "--config=../unpinned-marker.ts");
		expect(refused.stderr).not.toContain("unpinned-marker");
		expect([refused.code, refused.stderr.split("\n")[0]]).toEqual([
			2,
			"run: Vitest argument 1 isn't one the kit passes on",
		]);
		expect(refused.stdout).not.toContain("RUN");
	});

	// Mutation case: a copy of runner.ts whose pin goes on past an unpinned argument.
	it("passes --config and Vitest's typecheck options through once the kit's pin is removed", async () => {
		const copy = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-kit-pin-")));
		try {
			for (const file of ["repo.ts", "exec.ts"]) {
				writeFileSync(path.join(copy, file), readFileSync(path.join(kitDir, file)));
			}
			const parts = readFileSync(path.join(kitDir, "runner.ts"), "utf8").split(
				"throw new Error(`Vitest argument",
			);
			if (parts.length !== 2) throw new Error("runner.ts must hold the pin's throw once");
			const unpinned = parts.join("continue;\nthrow new Error(`Vitest argument");
			// The copy's own folder has no bootstrap.ts: it imports the checkout's by file URL.
			const imports = unpinned.split('"../../tools/verify/lib/bootstrap.ts"');
			if (imports.length !== 2) throw new Error("runner.ts must import bootstrap.ts once");
			const bootstrap = pathToFileURL(path.join(repoRoot, "tools/verify/lib/bootstrap.ts")).href;
			writeFileSync(path.join(copy, "runner.ts"), imports.join(JSON.stringify(bootstrap)));
			const loaded = (await import(
				pathToFileURL(path.join(copy, "runner.ts")).href
			)) as typeof import("../runner.ts");
			expect(loaded.parseRunArgs(["--heavy", "--config", "../x.ts"]).args).toEqual([
				...["run", "--mode", "heavy", "--config", "../x.ts"],
			]);
			for (const rest of unpinnedArgs.filter(([arg = ""]) => arg.includes("typecheck"))) {
				expect(loaded.parseRunArgs(rest).args).toEqual(["run", ...rest]);
			}
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	it.each([{ args: ["--help"] }, { args: ["-h"] }, { args: ["--", "--help"] }])(
		"prints wrapper help from an unconfigured directory for $args",
		async ({ args }) => {
			const bare = mkdtempSync(path.join(tmpdir(), "draftyak-kit-help-"));
			try {
				const result = await run(bare, ...args);
				expect(result.code).toBe(0);
				expect(result.stdout).toMatch(/^usage: node \.\.\/kit\/run\.ts/);
				expect(result.stdout).toContain("--typecheck");
				expect(result.stdout).toContain("-h | --help");
				expect(result.stderr).toBe("");
			} finally {
				rmdirSync(bare);
			}
		},
	);

	it("runs vitest.mjs with process.execPath, never a .cmd shim", () => {
		const vitest = resolveVitest();
		expect(path.basename(vitest)).toBe("vitest.mjs");
		expect(existsSync(vitest)).toBe(true);
	});

	it("maps --typecheck to tsc -b, the same with or without pnpm's `--`", () => {
		const typecheck = { tier: "unit", strict: false, args: ["-b"], typecheck: true };
		expect(parseRunArgs(["--typecheck"])).toStrictEqual(typecheck);
		expect(parseRunArgs(["--", "--typecheck"])).toStrictEqual(typecheck);
		expect(parseRunArgs(["--typecheck", "--"])).toStrictEqual(typecheck);
		// Vitest plans keep their exact shape.
		expect(parseRunArgs(["--heavy", "-t", "x"])).toStrictEqual({
			tier: "heavy",
			strict: false,
			args: ["run", "--mode", "heavy", "-t", "x"],
		});
	});

	it("refuses --typecheck with a tier, --strict or Vitest args, or without a tsconfig.json", async () => {
		const combined = [
			["--typecheck", "--heavy"],
			["--live", "--typecheck"],
			["--device", "--", "--typecheck"],
			["--typecheck", "--strict"],
			["--strict", "--typecheck"],
			["--typecheck", "-t", "x"],
			["--typecheck", "--", "--reporter=dot"],
			["-t", "x", "--typecheck"],
		];
		for (const argv of combined) {
			expect(() => parseRunArgs(argv), argv.join(" ")).toThrow("--typecheck runs tsc -b alone");
		}
		const bare = mkdtempSync(path.join(tmpdir(), "draftyak-kit-bare-"));
		try {
			const [refused, missing] = await Promise.all([
				run(kitDir, "--typecheck", "--strict"),
				run(bare, "--typecheck"),
			]);
			expect(refused.code).toBe(2);
			expect(refused.stderr).toContain("\nusage: node ../kit/run.ts [--heavy | --live | --device]");
			expect(refused.stderr).toContain("\n       node ../kit/run.ts --typecheck ");
			expect([missing.code, missing.stderr]).toEqual([
				2,
				expect.stringContaining("no tsconfig.json"),
			]);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	it("runs typescript's tsc bin with process.execPath, the package's own install first", () => {
		const tsc = resolveTsc();
		expect(path.basename(tsc)).toBe("tsc");
		expect(existsSync(tsc)).toBe(true);
		const own = mkdtempSync(path.join(tmpdir(), "draftyak-kit-tsc-"));
		try {
			const typescript = path.join(own, "node_modules", "typescript");
			mkdirSync(typescript, { recursive: true });
			const manifest = JSON.stringify({ name: "typescript", bin: { tsc: "./bin/tsc" } });
			writeFileSync(path.join(typescript, "package.json"), manifest);
			expect(resolveTsc(own)).toBe(path.join(typescript, "bin", "tsc"));
		} finally {
			rmSync(own, { recursive: true, force: true });
		}
	});

	it("passes a clean package's tsc -b and fails one with a type error", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "draftyak-kit-typecheck-"));
		const check = (name: string, source: string) => {
			const dir = path.join(root, name);
			mkdirSync(dir);
			const options = { strict: true, noEmit: true, types: [] };
			writeFileSync(
				path.join(dir, "tsconfig.json"),
				JSON.stringify({ compilerOptions: options, files: ["index.ts"] }),
			);
			writeFileSync(path.join(dir, "index.ts"), source);
			return run(dir, "--typecheck");
		};
		try {
			const [clean, broken] = await Promise.all([
				check("clean", "export const answer: number = 42;\n"),
				check("broken", 'export const answer: number = "42";\n'),
			]);
			expect(clean.code, clean.stdout + clean.stderr).toBe(0);
			expect(broken.stdout).toContain("TS2322");
			expect(broken.code).not.toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

// run.ts decides, with only node: built-ins, its start checks, the off notice (off.ts) and the
// stop line loaded, whether the folder's scripts may run at all. These runs use a copy of it in a git
// checkout of its own whose runner.ts throws on load, so a run that gets past those checks says so.
// Each starts as under a gated launcher, so the input gate (routes.test.cases.ts) isn't run here.
describe("run.ts before the rest of the kit loads", () => {
	const RUNNER_LOADED = "the runner of this copy loaded";
	const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-kit-entry-")));
	afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
	// A child without the flag, whatever this run has.
	const childEnv = { ...process.env, ...withoutReservedTests(process.env) };
	let copies = 0;

	// The text a mutation replaces must be in run.ts exactly once.
	function mutated(source: string, from: string, to: string): string {
		const parts = source.split(from);
		if (parts.length !== 2) throw new Error(`run.ts must hold ${JSON.stringify(from)} once`);
		return parts.join(to);
	}

	function checkout(change: (source: string) => string = (source) => source) {
		const repo = path.join(base, `copy-${++copies}`);
		const put = (rel: string, text: string): void => {
			mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
			writeFileSync(path.join(repo, rel), text);
		};
		const copy = (rel: string): void => put(rel, readFileSync(path.join(repoRoot, rel), "utf8"));
		put("package.json", JSON.stringify({ private: true, type: "module" }));
		copy("reserved-tests.ts");
		copy("tools/verify/lib/bootstrap.ts");
		for (const file of ["off.ts", "repo.ts", "exec.ts"]) copy(`spikes/kit/${file}`);
		put("spikes/kit/run.ts", change(readFileSync(path.join(kitDir, "run.ts"), "utf8")));
		put("spikes/kit/runner.ts", `throw new Error(${JSON.stringify(RUNNER_LOADED)});\n`);
		// The start checks need git to list the kit's helpers; untracked files count.
		const init = spawnSync("git", ["init", "-q"], { cwd: repo, env: gitEnv(), windowsHide: true });
		if (init.status !== 0) throw new Error("git init failed in the kit's copy");
		ownIgnores(repo, base);
		const env = { ...childEnv, [GATE_ROOT_ENV]: repo };
		const folder = (rel: string): string => {
			const dir = path.join(repo, rel);
			mkdirSync(dir, { recursive: true });
			return dir;
		};
		const start = async (cwd: string, script = path.join(repo, "spikes", "kit", "run.ts")) => {
			const result = await exec(process.execPath, [script], { cwd, env, timeoutMs: 60_000 });
			const lines = result.stderr.split(/\r?\n/).filter(Boolean);
			return {
				code: result.code,
				off: result.stdout.includes(OFF_NOTICE),
				runner: result.stderr.includes(RUNNER_LOADED),
				// The tripwire line and the stop line, once each, and nothing else: no path.
				refused: JSON.stringify(lines) === JSON.stringify([CWD_REFUSED, START_STOP_LINE]),
			};
		};
		return { repo, folder, start };
	}

	const ran = { code: 2, off: false, runner: true, refused: false };
	const off = { code: 0, off: true, runner: false, refused: false };
	const refused = { code: 2, off: false, runner: false, refused: true };
	// Reserved folder names: the word comes after eight letters, so an 8.3 alias drops it.
	const reservedName = (): string => `aaaaaaaa-${word()}`;
	// A folder's 8.3 alias; on Windows a volume without short names fails the case, never skips it.
	const alias = (dir: string): string => {
		const short = shortAlias(dir);
		if (short === null) throw new Error("this volume makes no 8.3 names; the case can't run");
		return short;
	};

	it("lists the copy's files as git does with no global excludes or attributes file, whatever the machine holds", () => {
		const { repo } = checkout();
		const env = { ...gitEnv(), ...machineGit(base) };
		const git = (...args: string[]): string =>
			spawnSync("git", args, { cwd: repo, env, encoding: "utf8", windowsHide: true }).stdout.trim();
		const file = "spikes/kit/run.ts";
		const seen = (): string[] => [
			git("ls-files", "-o", "--exclude-standard", "--", file),
			git("check-attr", "text", "--", file),
		];
		expect(seen()).toEqual([file, `${file}: text: unspecified`]);
		// Without the copy's own two settings, git reads the machine's files.
		git("config", "--unset", "core.excludesFile");
		git("config", "--unset", "core.attributesFile");
		expect(seen()).toEqual(["", `${file}: text: unset`]);
	});

	it("stops a reserved folder's run at the off notice, before any other kit module loads", async () => {
		const { folder, start } = checkout();
		expect(await start(folder(`spikes/${reservedName()}`))).toEqual(off);
		expect(await start(folder(`spikes/x-${word("_")}/src`))).toEqual(off);
	});

	it("reaches the runner from an ordinary folder", async () => {
		const { repo, folder, start } = checkout();
		expect(await start(folder("spikes/plain"))).toEqual(ran);
		expect(await start(repo)).toEqual(ran);
	});

	// A process started in a junction or a folder link keeps the link's path as its working folder
	// on Windows, which would hide the name behind it from the off decision: the alias check refuses
	// it, whatever is behind. Linux and macOS give the process the folder's real path instead, so
	// there the folder is judged by its own name.
	it("refuses a working folder reached through an ordinary-named link on Windows, and judges it by its real path elsewhere", async () => {
		const { repo, folder, start } = checkout();
		const behind = [
			[folder(`spikes/${reservedName()}`), win ? refused : off],
			[folder("spikes/plain"), win ? refused : ran],
		] as const;
		for (const [index, [target, outcome]] of behind.entries()) {
			const link = path.join(repo, "spikes", `link-${index}`);
			symlinkSync(target, link, "junction");
			expect(await start(link)).toEqual(outcome);
		}
	});

	it.runIf(win)(
		"refuses a working folder reached through an 8.3 alias of a reserved folder inside the checkout",
		async () => {
			const { repo, folder, start } = checkout();
			const reserved = folder(`spikes/${reservedName()}`);
			// The long names down to spikes, then the alias of the reserved folder.
			const cwd = path.join(repo, "spikes", path.basename(alias(reserved)));
			expect(reservedWord.test(path.basename(cwd))).toBe(false);
			expect(aliasedCwd(repo, cwd)).toBe(true);
			expect(await start(cwd)).toEqual(refused);
		},
	);

	it.runIf(win)("doesn't refuse an 8.3 alias above the checkout's root", async () => {
		const { repo, folder, start } = checkout();
		const plain = folder("spikes/plain");
		const reserved = folder(`spikes/x-${word()}`);
		const [shortPlain, shortRepo, shortReserved] = [alias(plain), alias(repo), alias(reserved)];
		// Started through the long path: the folder's own path isn't below that root.
		expect(await start(shortPlain)).toEqual(ran);
		// Started through the alias too, so the root and the folder share it.
		const script = path.join(shortRepo, "spikes", "kit", "run.ts");
		expect(await start(shortPlain, script)).toEqual(ran);
		// A reserved folder still stops at the off notice, judged by its real path.
		expect(await start(shortReserved)).toEqual(off);
		expect(await start(shortReserved, script)).toEqual(off);
	});

	it("judges the working folder by the same path below the real root", () => {
		const { repo, folder } = checkout();
		const plain = folder("spikes/plain");
		const link = path.join(repo, "spikes", "link");
		symlinkSync(plain, link, "junction");
		expect(aliasedCwd(repo, repo)).toBe(false);
		expect(aliasedCwd(repo, plain)).toBe(false);
		expect(aliasedCwd(repo, path.join(plain, "."))).toBe(false);
		expect(aliasedCwd(repo, tmpdir())).toBe(false);
		expect(aliasedCwd(repo, link)).toBe(true);
		// A folder that can't be resolved.
		expect(aliasedCwd(repo, path.join(repo, "spikes", "missing"))).toBe(true);
		if (win) expect(aliasedCwd(repo, path.join(repo, "SPIKES", "Plain"))).toBe(false);
	});

	// Mutation cases: each check removed from a copy, the run it stopped reaches the runner.
	it("reaches the runner from a reserved folder when the off check is removed", async () => {
		const { folder, start } = checkout((source) =>
			mutated(source, "if (reservedSpikeOff(deps.cwd, env)) {", "if (false) {"),
		);
		expect(await start(folder(`spikes/${reservedName()}`))).toEqual(ran);
	});

	// Which check stands between a link to a reserved folder and the runner: on Windows the alias
	// check, with the off check no help; on Linux and macOS the off check, which reads the real path
	// the process got, so the alias check has nothing to refuse there.
	it("reaches the runner through a link to a reserved folder only once the check that stops it there is removed", async () => {
		const linked = (check: string) => {
			const { repo, folder, start } = checkout((source) => mutated(source, check, "if (false) {"));
			const link = path.join(repo, "spikes", "link");
			symlinkSync(folder(`spikes/${reservedName()}`), link, "junction");
			return start(link);
		};
		expect(await linked("if (aliasedCwd(deps.root, deps.cwd)) {")).toEqual(win ? ran : off);
		expect(await linked("if (reservedSpikeOff(deps.cwd, env)) {")).toEqual(win ? refused : ran);
	});
});

describe("ports.ts", () => {
	it("hands out distinct bindable ports, never the reserved ones", async () => {
		const ports = await freePorts(6);
		expect(new Set(ports).size).toBe(6);
		expect(ports.filter((port) => [1455, 9229, 47613, 47614, 47615].includes(port))).toEqual([]);
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(ports[0], "127.0.0.1", resolve));
		await new Promise((resolve) => server.close(resolve));
	});
});
