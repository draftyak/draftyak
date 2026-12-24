import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { absolutePathOnly } from "../../tools/verify/lib/bootstrap.ts";
import { findPackageDir, kitDir, repoRoot } from "./repo.ts";

const usage = [
	"usage: node ../kit/run.ts [--heavy | --live | --device] [--strict] [--] [vitest args]",
	"       node ../kit/run.ts --typecheck   (tsc -b, with no other argument)",
	"       node ../kit/run.ts -h | --help   (this text, with no other argument)",
].join("\n");

export interface RunPlan {
	readonly tier: "unit" | "heavy" | "live" | "device";
	readonly strict: boolean;
	readonly args: readonly string[];
	// --typecheck: args are tsc's, not Vitest's.
	readonly typecheck?: boolean;
}

// The Vitest arguments the kit passes on, besides file and line filters: they narrow which tests run,
// change output or load the same config another way. -t and --exclude take a value next to them
// (--exclude also after =), --configLoader takes native, and --fsModuleCachePath a new cache
// folder (newCache); a value never starts with -.
const PASSED: ReadonlySet<string> = new Set([
	"--silent",
	"--reporter=default",
	"--reporter=dot",
	"--reporter=verbose",
	"--allowOnly",
	"--configLoader=native",
]);
const takesValue = (arg: string, value: string): boolean => {
	if (arg === "--configLoader") return value === "native";
	if (arg === "--fsModuleCachePath") return newCache(value);
	return (arg === "-t" || arg === "--exclude") && /^[^-]/.test(value);
};

const errorCode = (error: unknown): unknown =>
	typeof error === "object" && error !== null && "code" in error ? error.code : undefined;

// Whether nothing at all is at `at`, not even a link.
function absent(at: string): boolean {
	try {
		lstatSync(at);
		return false;
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

// Where `dir` really is: the real path of its nearest folder that exists, then the rest as given;
// null where something on the way is there but can't be resolved.
function realLocation(dir: string): string | null {
	for (let up = dir; ; up = path.dirname(up)) {
		try {
			return path.join(realpathSync.native(up), path.relative(up, dir));
		} catch {
			if (!absent(up) || path.dirname(up) === up) return null;
		}
	}
}

// Vitest keeps the modules it transformed in this folder and loads them back from it, so a filled one
// could hand it code the gate never checked. The kit passes only an absolute path, written as Node
// writes it, whose real place is below the system temp folder, with nothing there yet or an empty
// folder. Vitest's own path functions take every backslash for a separator and a device path for a
// relative one, so the path must read alike to both: on Windows it starts with a drive letter and a
// backslash, and elsewhere it holds no backslash.
function newCache(dir: string): boolean {
	const alike = process.platform === "win32" ? /^[A-Za-z]:\\/.test(dir) : !dir.includes("\\");
	if (!alike || path.resolve(dir) !== dir) return false;
	const real = realLocation(dir);
	if (real === null || below(real, realpathSync.native(tmpdir())) === null) return false;
	try {
		return readdirSync(dir).length === 0;
	} catch (error) {
		return errorCode(error) === "ENOENT";
	}
}

// Kit flags first, read across any `--`: from bash and cmd, `pnpm test:heavy -- --strict` passes
// one; PowerShell's pnpm.ps1 drops it. The first other argument starts Vitest's, which pass only in
// the forms above: a config, root, setup file, pool, environment or other reporter would load code
// the gate never checked, so any other argument is a usage error before Vitest starts. The message
// counts its place and never prints it.
export function parseRunArgs(argv: readonly string[]): RunPlan {
	let tier: RunPlan["tier"] = "unit";
	let strict = false;
	let typecheck = false;
	let index = 0;
	for (; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--strict") {
			strict = true;
		} else if (arg === "--typecheck") {
			typecheck = true;
		} else if (arg === "--heavy" || arg === "--live" || arg === "--device") {
			if (tier !== "unit") throw new Error(`one tier at a time\n${usage}`);
			tier = arg.slice(2) as RunPlan["tier"];
		} else if (arg !== "--") {
			break;
		}
	}
	const rest = argv.slice(index);
	if (typecheck || rest.some((arg) => /^--typecheck(?:=|$)/.test(arg))) {
		if (tier !== "unit" || strict || rest.length > 0) {
			throw new Error(`--typecheck runs tsc -b alone: no tier, --strict or Vitest args\n${usage}`);
		}
		return { tier, strict, args: ["-b"], typecheck: true };
	}
	if (rest.some((arg) => /^--mode(?:=|$)/.test(arg))) {
		throw new Error(`pick the tier with --heavy, --live or --device, not --mode\n${usage}`);
	}
	for (let at = 0; at < rest.length; at++) {
		const arg = rest[at] ?? "";
		if (/^[^-]/.test(arg) || PASSED.has(arg) || /^--exclude=[^-]/.test(arg)) continue;
		if (takesValue(arg, rest[at + 1] ?? "")) {
			at++;
			continue;
		}
		throw new Error(`Vitest argument ${at + 1} isn't one the kit passes on\n${usage}`);
	}
	return { tier, strict, args: ["run", ...(tier === "unit" ? [] : ["--mode", tier]), ...rest] };
}

// A bin from the package's own install, else the workspace root's; run with process.execPath.
function resolveBin(name: string, bin: string, fallback: string, from: string): string {
	const dir = findPackageDir(name, from) ?? findPackageDir(name, kitDir);
	if (dir === null) throw new Error(`${name} isn't installed: run pnpm install`);
	const json = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
		bin?: Record<string, string>;
	};
	return path.join(dir, json.bin?.[bin] ?? fallback);
}

export function resolveVitest(from: string = process.cwd()): string {
	return resolveBin("vitest", "vitest", "vitest.mjs", from);
}

export function resolveTsc(from: string = process.cwd()): string {
	return resolveBin("typescript", "tsc", "bin/tsc", from);
}

// Without its own config Vitest would run every test file below the folder, in no tier.
export function assertVitestConfig(dir: string = process.cwd()): void {
	const names = ["ts", "mts", "cts", "js", "mjs", "cjs"].map((ext) => `vitest.config.${ext}`);
	if (!names.some((name) => existsSync(path.join(dir, name)))) {
		throw new Error(`no vitest.config.ts in ${dir}: run it from a package that has one\n${usage}`);
	}
}

// A folder without one is a usage error, not a failed check.
export function assertTsconfig(dir: string = process.cwd()): void {
	if (!existsSync(path.join(dir, "tsconfig.json"))) {
		throw new Error(`no tsconfig.json in ${dir}: run it from a package that has one\n${usage}`);
	}
}

// The reserved proof (tools/verify/lib/proof.ts) gives its typecheck call this folder: each tsc run
// started here writes one mark there, so the proof can tell a run from a cache replay.
export const TYPECHECK_MARKS = "DRAFTYAK_TYPECHECK_MARKS";

// One tsc run's mark, in a new file of its own: { version: 1, package, code }, where package is the
// package's folder below the repository root. It prints nothing, and throws when the file can't be
// written.
export function writeTypecheckMark(dir: string, pkg: string, code: number): void {
	const mark = { version: 1, package: pkg, code };
	const file = path.join(dir, `${randomUUID()}.json`);
	writeFileSync(file, `${JSON.stringify(mark)}\n`, { flag: "wx" });
}

function below(file: string, root: string): string | null {
	const rel = path.relative(root, file);
	if (rel === "" || path.isAbsolute(rel)) return null;
	const slashed = rel.split(path.sep).join("/");
	return slashed === ".." || slashed.startsWith("../") ? null : slashed;
}

// The package folder below the repository root, as the given path or else the real one shows it.
function packageDir(dir: string): string | null {
	const given = below(path.resolve(dir), repoRoot);
	if (given !== null) return given;
	try {
		return below(realpathSync.native(dir), realpathSync.native(repoRoot));
	} catch {
		return null;
	}
}

// Where this typecheck's mark goes: nothing without the variable.
function markTarget(env: NodeJS.ProcessEnv): { dir: string; pkg: string } | undefined {
	const dir = env[TYPECHECK_MARKS];
	if (dir === undefined) return undefined;
	if (!path.isAbsolute(dir)) throw new Error(`${TYPECHECK_MARKS} must be an absolute folder`);
	const pkg = packageDir(process.cwd());
	if (pkg === null) {
		throw new Error(`${TYPECHECK_MARKS} needs a package folder below the repository root`);
	}
	return { dir, pkg };
}

const reason = (error: unknown): string =>
	(error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";

// run.ts loads this module only once the folder's scripts may run.
export function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
	try {
		const args = argv[0] === "--" ? argv.slice(1) : argv;
		if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
			console.log(usage);
			return;
		}
		const plan = parseRunArgs(argv);
		if (plan.typecheck) assertTsconfig();
		else assertVitestConfig();
		const marks = plan.typecheck ? markTarget(env) : undefined;
		// PATH's absolute entries outside the checkout only: pnpm put node_modules/.bin first on the
		// script's PATH, where a dependency's bin could take the name of node, git or pnpm, which a
		// test may start.
		const strict = plan.strict ? { ...env, DRAFTYAK_STRICT_SKIPS: "1" } : env;
		const childEnv = absolutePathOnly(strict, undefined, repoRoot);
		const bin = plan.typecheck ? resolveTsc() : resolveVitest();
		// Vitest and tsc get Ctrl+C from the console themselves; stay alive until they have shut down.
		process.on("SIGINT", () => {});
		let started = true;
		spawn(process.execPath, [bin, ...plan.args], { env: childEnv, stdio: "inherit" })
			.once("error", (error) => {
				started = false;
				console.error(`run: ${error.message}`);
				process.exitCode = 2;
			})
			.once("close", (code) => {
				const exit = code ?? 1;
				if (marks !== undefined && started) {
					try {
						writeTypecheckMark(marks.dir, marks.pkg, exit);
					} catch (error) {
						console.error(`run: the typecheck mark wasn't written (${reason(error)})`);
						process.exitCode = 2;
						return;
					}
				}
				process.exitCode ??= exit;
			});
	} catch (error) {
		console.error(`run: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 2;
	}
}
