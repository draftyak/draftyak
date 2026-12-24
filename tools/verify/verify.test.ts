import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	RESERVED_TESTS,
	reservedPackageDirs,
	reservedTestsOn,
	reservedTurboArgs,
	reservedWord,
	TURBO_USAGE,
	withoutReservedTests,
} from "../../reserved-tests.ts";
import { GIT_REPO_VARS } from "./lib/bootstrap.ts";
import { childLifecycleLine, context, directInvocationKind } from "./lib/context.ts";
import type { GateResult } from "./lib/gate.ts";
import type { Profile } from "./lib/registry.ts";
import type { ChildLifecycleEvent, Invocation, RunOptions } from "./lib/spawn.ts";
import { telemetryOff } from "./lib/tools.ts";
import { STOP_LINE } from "./reserved-tripwire.ts";
import {
	type LibraryChange,
	mutatedLibrary,
	PLANTED,
	plantedPath,
	plantTools,
	reachedIn,
	scrub,
	word,
} from "./test/temp-repo.ts";
import { launch } from "./turbo.ts";
import { type Dirs, main, type VerifyDeps } from "./verify.ts";

const tmp = mkdtempSync(path.join(tmpdir(), "draftyak-verify-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const repoRoot = path.resolve(import.meta.dirname, "..", "..");

// git acts on the repository, index or working tree these name, which a git hook exports.
const elsewhere = {
	GIT_DIR: "/elsewhere/.git",
	GIT_WORK_TREE: "/elsewhere",
	GIT_INDEX_FILE: "/elsewhere/index",
};
// The names of git's repository variables an env sets, in any spelling.
const gitVars = (env: NodeJS.ProcessEnv | undefined): string[] =>
	Object.entries(env ?? {}).flatMap(([name, value]) =>
		value !== undefined && GIT_REPO_VARS.includes(name.toUpperCase()) ? [name] : [],
	);

function write(dir: string, name: string, source: string): void {
	mkdirSync(path.join(tmp, dir), { recursive: true });
	writeFileSync(path.join(tmp, dir, `${name}.ts`), source);
}

const envCheck =
	"process.exit(process.env.DY_PROBE === '1' && process.env.DO_NOT_TRACK === '1' && process.env.PATH ? 0 : 1)";
// A passing gate's listing root reaches every child as the launcher marker. The marker cases' gate
// gives a root of its own, which no parent's marker holds.
const markerRoot = path.join(tmp, "gate-root");
const markerCheck = `process.exit(process.env.DRAFTYAK_GATE_ROOT === ${JSON.stringify(markerRoot)} ? 0 : 1)`;
const captureCheck = [
	"async (ctx) => {",
	"  const seen = [];",
	"  for (let index = 0; index < 2; index += 1) {",
	'    const result = await ctx.capture(process.execPath, ["-e", "process.stdout.write(\\"CACHEHIT/REPLAYED private-argv private-env private-cwd private-message\\");process.stderr.write(\'private-stderr\')", "private-argv"], {',
	'      env: { DY_PRIVATE_SENTINEL: "private-env" },',
	"      onLifecycle: (event) => seen.push(event),",
	"    });",
	'    if (result.code !== 0 || result.stdout !== "CACHEHIT/REPLAYED private-argv private-env private-cwd private-message" || result.stderr !== "private-stderr" || seen.at(-1)?.type !== "close")',
	'      return { status: "failed", reason: "capture lifecycle changed" };',
	"  }",
	'  const starts = seen.filter((event) => event.type === "start");',
	"  return starts.length === 2 && starts[0].invocationId !== starts[1].invocationId",
	'    ? { status: "passed" } : { status: "failed", reason: "invocation identity repeated" };',
	"}",
].join("\n");
const observerFailureCheck = [
	"async (ctx) => {",
	'  await ctx.capture(process.execPath, ["-e", "process.stdout.write(\'CACHEHIT/REPLAYED\')"], {',
	'    onLifecycle: () => { throw new Error("private-observer-message"); },',
	"  });",
	'  return { status: "passed" };',
	"}",
].join("\n");
const steps: Record<string, [profiles: string[], run: string]> = {
	"observer-failure": [["observer-failure"], observerFailureCheck],
	"capture-child": [["capture"], captureCheck],
	pass: [["ok", "all", "skip", "mixed"], `async () => ({ status: "passed" })`],
	fail: [["all", "failing"], `async () => ({ status: "failed", reason: "broken" })`],
	skip: [["skip"], `async () => ({ status: "skipped", reason: "not here" })`],
	incomplete: [
		["incomplete", "mixed", "failing"],
		`async () => ({ status: "incomplete", reason: "needs the opted-in run" })`,
	],
	env: [
		["env"],
		`async (ctx) => (await ctx.node(["-e", ${JSON.stringify(envCheck)}], { env: { DY_PROBE: "1" } })) === 0 ? { status: "passed" } : { status: "failed", reason: "env replaced" }`,
	],
	marker: [
		["marker"],
		`async (ctx) => (await ctx.node(["-e", ${JSON.stringify(markerCheck)}])) === 0 ? { status: "passed" } : { status: "failed", reason: "no marker" }`,
	],
};
for (const [name, [profiles, run]] of Object.entries(steps)) {
	const step = `{ name: "${name}", order: 1, profiles: ${JSON.stringify(profiles)}, run: ${run} }`;
	write("steps", name, `export const step = ${step};\n`);
}
for (const name of [
	...["ok", "all", "skip", "env", "incomplete", "mixed", "failing", "marker"],
	...["capture", "observer-failure"],
]) {
	const select = `(steps) => steps.filter((step) => step.profiles.includes("${name}"))`;
	write(
		"profiles",
		name,
		`export const profile = { name: "${name}", description: "", select: ${select} };\n`,
	);
}
write(
	"misnamed",
	"other",
	`export const step = { name: "renamed", order: 1, profiles: [], run: async () => ({ status: "passed" }) };\n`,
);

const dirs: Dirs = { steps: path.join(tmp, "steps"), profiles: path.join(tmp, "profiles") };

type Verify = typeof import("./verify.ts");
type Context = typeof import("./lib/context.ts");

// The start check and the input gate passed: routes.test.cases.ts and the real-tree tests run the real
// ones; these cases are about what verify does after them.
const passed: VerifyDeps = {
	startCheck: () => [],
	gate: async (): Promise<GateResult> => ({
		ok: true,
		lines: ["reserved check: stubbed"],
		listing: { root: repoRoot, entries: [], untracked: [] },
		tracked: [],
	}),
};

async function verify(
	argv: string[],
	at: Dirs = dirs,
	entry: Verify["main"] = main,
	deps: VerifyDeps = passed,
): Promise<{ code: number; lines: string[] }> {
	const lines: string[] = [];
	const collect = (...parts: unknown[]): void => {
		lines.push(...parts.join(" ").split("\n"));
	};
	const log = vi.spyOn(console, "log").mockImplementation(collect);
	const error = vi.spyOn(console, "error").mockImplementation(collect);
	try {
		return { code: await entry(argv, at, deps), lines };
	} finally {
		log.mockRestore();
		error.mockRestore();
	}
}

// verify.ts and what it loads, in a folder of their own: the copy's tools/verify folder.
let mutants = 0;
function verifyCopy(): string {
	const dir = path.join(tmp, `mutant-${++mutants}`);
	const lib = ["bootstrap", "context", "registry", "spawn", "tools"].map((f) => `lib/${f}.ts`);
	for (const file of ["reserved-tests.ts", "verify.ts", ...lib]) {
		const rel = file === "reserved-tests.ts" ? file : `tools/verify/${file}`;
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), readFileSync(path.join(repoRoot, rel), "utf8"));
	}
	return path.join(dir, "tools", "verify");
}

// The copy as it is: the mutation cases' control, which must do what the real module does.
async function unchanged<T>(entry: string): Promise<T> {
	return (await import(pathToFileURL(path.join(verifyCopy(), entry)).href)) as T;
}

// The copy with one text of one of its files replaced: the committed mutation cases. The text must
// be there exactly once.
async function mutant<T>(changed: string, from: string, to: string, entry: string): Promise<T> {
	const dir = verifyCopy();
	const target = path.join(dir, changed);
	const parts = readFileSync(target, "utf8").split(from);
	if (parts.length !== 2) throw new Error(`${changed} must hold ${JSON.stringify(from)} once`);
	writeFileSync(target, parts.join(to));
	return (await import(pathToFileURL(path.join(dir, entry)).href)) as T;
}

// The lines after the gate's check line, which a passing gate prints first.
const afterGate = (lines: readonly string[]): string[] =>
	lines[0]?.startsWith("reserved check: ") === true ? lines.slice(1) : [...lines];

describe("verify", () => {
	it.each(["-h", "--help"])("advertises %s without loading a registry", async (flag) => {
		const missing = path.join(tmp, "help-does-not-load-this");
		const result = await verify([flag], { steps: missing, profiles: missing });
		expect(result.code).toBe(0);
		expect(result.lines[0]).toContain("[-h | --help]");
	});

	it.each([
		[["--profile", "ok"], 0, "verify: 1/1 steps passed"],
		[["--profile", "all"], 1, "verify: 1/2 steps passed"],
		[["--profile", "skip"], 0, "verify: 1/1 steps passed, 1 skipped"],
		[["--profile", "env"], 0, "verify: 1/1 steps passed"],
		[["--", "--profile", "ok"], 0, "verify: 1/1 steps passed"],
		[["--profile", "incomplete"], 3, "verify: 0/1 steps passed, 1 incomplete"],
		[["--profile", "mixed"], 3, "verify: 1/2 steps passed, 1 incomplete"],
		[["--profile", "failing"], 1, "verify: 0/2 steps passed, 1 incomplete"],
	])("%j exits %i and ends with %j", async (argv, code, summary) => {
		const result = await verify(argv);
		expect(result.code).toBe(code);
		expect(result.lines.at(-1)).toBe(summary);
	});

	it.each([
		[
			["--profile", "nope"],
			'verify: unknown profile "nope" (known: all, capture, env, failing, incomplete, marker, mixed, observer-failure, ok, skip)',
		],
		[["--bogus"], "verify: Unknown option '--bogus'"],
		[["--profile", "ok", "extra"], "verify: Unexpected argument 'extra'"],
	])("%j is a usage error (exit 2)", async (argv, error) => {
		const result = await verify(argv);
		expect(result.code).toBe(2);
		expect(afterGate(result.lines)[0]).toContain(error);
	});

	it("refuses a step file whose step has another name (exit 2)", async () => {
		const result = await verify(["--list"], { ...dirs, steps: path.join(tmp, "misnamed") });
		expect(result.code).toBe(2);
		expect(afterGate(result.lines)[0]).toMatch(/other\.ts must export a step named "other"$/);
	});

	it("refuses DRAFTYAK_RESERVED_TESTS other than unset or 1 before any step (exit 2)", async () => {
		vi.stubEnv(RESERVED_TESTS, "yes");
		try {
			const result = await verify(["--profile", "ok"]);
			expect(result).toEqual({
				code: 2,
				lines: [`verify: ${RESERVED_TESTS} must be unset (off) or exactly 1 (on), not "yes"`],
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});

	// Mutation case: the same run, with incomplete steps no longer counted; the copy as it is returns 3.
	it("returns 0 for an incomplete run once incomplete steps aren't counted", async () => {
		const { main: copy } = await unchanged<Verify>("verify.ts");
		expect((await verify(["--profile", "mixed"], dirs, copy)).code).toBe(3);
		const { main: counted } = await mutant<Verify>(
			"verify.ts",
			"return failed > 0 ? 1 : incomplete > 0 ? 3 : 0;",
			"return failed > 0 ? 1 : 0;",
			"verify.ts",
		);
		expect((await verify(["--profile", "mixed"], dirs, counted)).code).toBe(0);
	});
});

// The start check, then the flag, then the input gate, all before the registry loads the steps.
describe("verify's checks before any step", () => {
	const START =
		"reserved tripwire: 1 start file(s) or folder(s) failed their kind check; nothing was loaded";
	const refusing: GateResult = {
		ok: false,
		lines: ["reserved tripwire: 1 listed path(s) stubbed", STOP_LINE],
		listing: null,
		tracked: [],
	};
	const calls: string[] = [];
	const deps = (gate: GateResult = refusing, start = false): VerifyDeps => ({
		startCheck: () => {
			calls.push("start");
			return start ? [{ rel: "tools/verify/lib/gate.ts", kind: "link" }] : [];
		},
		gate: async () => {
			calls.push("gate");
			return gate;
		},
	});
	afterEach(() => {
		calls.length = 0;
		vi.unstubAllEnvs();
	});

	it("stops at a failed start check with its two lines, before the flag and the gate (exit 1)", async () => {
		vi.stubEnv(RESERVED_TESTS, "yes");
		const result = await verify(["--profile", "ok"], dirs, main, deps(refusing, true));
		expect(result).toEqual({ code: 1, lines: [START, STOP_LINE] });
		expect(calls).toEqual(["start"]);
	});

	it("checks the flag before the gate (exit 2)", async () => {
		vi.stubEnv(RESERVED_TESTS, "yes");
		expect((await verify(["--profile", "ok"], dirs, main, deps())).code).toBe(2);
		expect(calls).toEqual(["start"]);
	});

	it("stops at a refusing gate with its lines, and runs no step, --list included (exit 1)", async () => {
		for (const argv of [["--profile", "ok"], ["--list"]]) {
			const result = await verify(
				argv,
				{ ...dirs, steps: path.join(tmp, "misnamed") },
				main,
				deps(),
			);
			expect(result).toEqual({ code: 1, lines: refusing.lines });
		}
		expect(calls).toEqual(["start", "gate", "start", "gate"]);
	});

	it("prints the usage for --help without a start check or a gate", async () => {
		const result = await verify(["--help"], dirs, main, deps(refusing, true));
		expect([result.code, calls]).toEqual([0, []]);
	});

	// --help and --list each end the run with 0 before any step: a root script holding one, with the
	// --profile a workflow adds, must fail rather than pass with no step run.
	const LONE: readonly (readonly string[])[] = [
		["--help", "--profile", "ok"],
		["--profile", "ok", "--help"],
		["-h", "--profile", "ok"],
		["--list", "--profile", "ok"],
		["--profile", "ok", "--list"],
		["--", "--list", "--profile", "ok"],
		["--help", "--list"],
		["--list", "--list"],
	];

	it.each(LONE.map((argv) => [argv] as const))(
		"refuses %j as a usage error, before the start check and the gate (exit 2)",
		async (argv) => {
			const result = await verify([...argv], dirs, main, deps(refusing, true));
			expect([result.code, calls, result.lines[0]]).toEqual([
				2,
				[],
				"verify: --help and --list take no other argument",
			]);
		},
	);

	it("takes --help and --list as the one argument, after a leading -- too", async () => {
		for (const argv of [["--help"], ["-h"], ["--", "--help"]]) {
			const result = await verify(argv, dirs, main, deps(refusing, true));
			expect([argv, result.code, calls]).toEqual([argv, 0, []]);
		}
		for (const argv of [["--list"], ["--", "--list"]]) {
			const result = await verify(argv);
			expect([argv, result.code, afterGate(result.lines)[0]]).toEqual([argv, 0, "all: "]);
		}
	});

	// Mutation case: with either taken beside other arguments, a workflow's --profile run of a script
	// that holds --list or --help exits 0 with no step run; the copy as it is refuses it.
	it("exits 0 with no step run for --list or --help beside a profile once either may come with other arguments", async () => {
		const { main: copy } = await unchanged<Verify>("verify.ts");
		expect((await verify(["--list", "--profile", "ok"], dirs, copy)).code).toBe(2);
		const { main: loose } = await mutant<Verify>(
			"verify.ts",
			"(options.help || options.list) && args.length !== 1",
			"false",
			"verify.ts",
		);
		for (const argv of [
			["--list", "--profile", "ok"],
			["--help", "--profile", "ok"],
		]) {
			const result = await verify(argv, dirs, loose);
			const ran = result.lines.some((line) => line.startsWith("verify: profile "));
			expect([argv, result.code, ran]).toEqual([argv, 0, false]);
		}
	});

	// Under pnpm test the launcher has already given this run a marker, this checkout's root: the
	// parent's marker here is that root, and the gate's listing root another.
	const marking: VerifyDeps = {
		startCheck: () => [],
		gate: async () => ({
			ok: true,
			lines: ["reserved check: stubbed"],
			listing: { root: markerRoot, entries: [], untracked: [] },
			tracked: [],
		}),
	};

	it("gives every step's children the marker of a passing gate, whatever marker the parent holds", async () => {
		vi.stubEnv("DRAFTYAK_GATE_ROOT", repoRoot);
		expect((await verify(["--profile", "marker"], dirs, main, marking)).code).toBe(0);
	});

	it("leaves the children the parent's marker once verify sets none", async () => {
		vi.stubEnv("DRAFTYAK_GATE_ROOT", repoRoot);
		const { main: copy } = await unchanged<Verify>("verify.ts");
		expect((await verify(["--profile", "marker"], dirs, copy, marking)).code).toBe(0);
		const { main: unmarked } = await mutant<Verify>(
			"verify.ts",
			"{ ...process.env, [bootstrap.GATE_ROOT_ENV]: listing.root }",
			"{ ...process.env }",
			"verify.ts",
		);
		expect((await verify(["--profile", "marker"], dirs, unmarked, marking)).code).toBe(1);
	});

	// Mutation case: with the gate's verdict ignored, the same refusing gate runs the steps; the copy
	// as it is stops there.
	it("runs the steps behind a refusing gate once its verdict is ignored", async () => {
		const { main: copy } = await unchanged<Verify>("verify.ts");
		const stopped = await verify(["--profile", "ok"], dirs, copy, deps());
		expect(stopped).toEqual({ code: 1, lines: refusing.lines });
		const { main: ungated } = await mutant<Verify>(
			"verify.ts",
			"const listing = result?.ok === true ? result.listing : null;",
			"const listing = result?.listing ?? { root: '', entries: [], untracked: [] };",
			"verify.ts",
		);
		const result = await verify(["--profile", "ok"], dirs, ungated, deps());
		expect(result.code).toBe(0);
		expect(result.lines.at(-1)).toBe("verify: 1/1 steps passed");
	});
});

// What each step's children get from verify.
describe("verify's step context", () => {
	const profile: Profile = { name: "probe", description: "", select: () => [] };
	type Started = { invocation: Invocation; options: RunOptions | undefined };
	function recorder(): {
		started: Started[];
		start: (i: Invocation, o?: RunOptions) => Promise<number>;
	} {
		const started: Started[] = [];
		return {
			started,
			start: async (invocation, options) => {
				started.push({ invocation, options });
				return 0;
			},
		};
	}
	// pnpm's entry script as pnpm names it to what it runs. These cases record the children and
	// start none, so the pnpm child is resolved from here, however this host installed pnpm.
	const pnpmEntry = path.join(tmp, "pnpm", "bin", "pnpm.mjs");
	// The parent's env with the flag on: the children must not inherit it.
	const optedIn: NodeJS.ProcessEnv = {
		...process.env,
		...withoutReservedTests(process.env),
		[RESERVED_TESTS]: "1",
		npm_execpath: pnpmEntry,
	};
	const flags = (started: readonly Started[]): boolean[] =>
		started.map(({ options }) => reservedTestsOn(options?.env ?? {}));
	// Whether an env sets the flag in any spelling, whatever the platform reads.
	const spelled = (env: NodeJS.ProcessEnv | undefined): boolean =>
		Object.entries(env ?? {}).some(
			([name, value]) => value !== undefined && name.toUpperCase() === RESERVED_TESTS,
		);

	async function everyChild(ctx: ReturnType<typeof context>, env?: NodeJS.ProcessEnv) {
		const options = env === undefined ? undefined : { env };
		await ctx.node(["-e", "0"], options);
		await ctx.run(process.execPath, ["-e", "0"], options);
		await ctx.pnpm(["--version"], options);
		await ctx.biome(["--version"], options);
		await ctx.turbo(["run", "typecheck"], options);
	}

	it("starts no child with the flag unless the call sets it, a forwarded ctx.env included", async () => {
		const { started, start } = recorder();
		const ctx = context(profile, start, optedIn);
		expect([reservedTestsOn(ctx.env), spelled(ctx.env), ctx.reservedTests]).toEqual([
			false,
			false,
			true,
		]);
		await everyChild(ctx);
		await everyChild(ctx, { [RESERVED_TESTS]: undefined });
		await everyChild(ctx, ctx.env);
		await everyChild(ctx, { ...ctx.env, X: "1" });
		await everyChild(ctx, { [RESERVED_TESTS]: "1" });
		expect(flags(started)).toEqual([...Array(20).fill(false), ...Array(5).fill(true)]);
		// The five children everyChild starts each time: node, a command, pnpm, biome and turbo.
		const kinds = started.map(({ invocation: { command, args } }) => {
			if (command !== process.execPath) return path.parse(command).name;
			return args[0] === pnpmEntry ? "pnpm" : "node";
		});
		const five = ["node", "node", "pnpm", "biome", "turbo"];
		expect(kinds).toEqual([...five, ...five, ...five, ...five, ...five]);
		expect(started[2]?.invocation).toEqual({
			command: process.execPath,
			args: [pnpmEntry, "--version"],
		});
		expect(started.every(({ options }) => options?.cwd === repoRoot)).toBe(true);
		const flag = `process.stdout.write(process.env.${RESERVED_TESTS} ?? "unset")`;
		for (const options of [undefined, { env: ctx.env }]) {
			const captured = await ctx.capture(process.execPath, ["-e", flag], options);
			expect([captured.code, captured.stdout]).toEqual([0, "unset"]);
		}
	});

	// The mutation cases' contexts: a copy of the library with one text of lib/context.ts replaced.
	async function contextWith(from: string, to: string): Promise<Context["context"]> {
		const copied = mutatedLibrary(tmp, [{ file: "tools/verify/lib/context.ts", from, to }]);
		return ((await import(copied("tools/verify/lib/context.ts"))) as Context).context;
	}

	it("forwards the parent's flag once ctx.env is the parent's again", async () => {
		const forwarding = await contextWith("env: base,", "env,");
		const { started, start } = recorder();
		const ctx = forwarding(profile, start, optedIn);
		await ctx.node(["-e", "0"], { env: ctx.env });
		await ctx.run(process.execPath, ["-e", "0"], { env: ctx.env });
		expect(flags(started)).toEqual([true, true]);
	});

	it("starts children with the parent's flag once the strip is removed", async () => {
		const unstripped = await contextWith(
			"env: outside({ ...base, ...options?.env }),",
			"env: outside({ ...env, ...options?.env }),",
		);
		const { started, start } = recorder();
		const ctx = unstripped(profile, start, optedIn);
		await ctx.node(["-e", "0"]);
		await ctx.run(process.execPath, ["-e", "0"]);
		expect(flags(started)).toEqual([true, true]);
	});

	// Windows reads the flag in any case, so another spelling turns it on there; every platform's
	// children leave each spelling out.
	it("leaves no spelling of the flag in any child", async () => {
		const { started, start } = recorder();
		const parent = { ...process.env, ...withoutReservedTests(process.env) };
		const ctx = context(profile, start, {
			...parent,
			Draftyak_Reserved_Tests: "1",
			npm_execpath: pnpmEntry,
		});
		expect(ctx.reservedTests).toBe(process.platform === "win32");
		await everyChild(ctx);
		await everyChild(ctx, ctx.env);
		expect(started.length).toBe(10);
		expect(started.filter(({ options }) => spelled(options?.env)).length).toBe(0);
		expect(spelled(ctx.env)).toBe(false);
	});

	it("starts every child without git's repository variables, in any case, with optional locks off", async () => {
		const { started, start } = recorder();
		const ctx = context(profile, start, { ...optedIn, ...elsewhere });
		await everyChild(ctx);
		await everyChild(ctx, ctx.env);
		expect(gitVars(ctx.env)).toEqual([]);
		expect(started.flatMap(({ options }) => gitVars(options?.env))).toEqual([]);
		const locks = started.map(({ options }) => options?.env?.GIT_OPTIONAL_LOCKS);
		expect(locks).toEqual(Array(10).fill("0"));
	});

	it("passes GIT_DIR to a step's children once the base keeps it", async () => {
		const keeping = await contextWith(
			"const base = outside(gitChildEnv(env));",
			"const base = outside({ ...gitChildEnv(env), GIT_DIR: env.GIT_DIR });",
		);
		const { started, start } = recorder();
		const ctx = keeping(profile, start, { ...optedIn, ...elsewhere });
		await ctx.node(["-e", "0"]);
		await ctx.run(process.execPath, ["-e", "0"]);
		expect(started.map(({ options }) => options?.env?.GIT_DIR)).toEqual([
			elsewhere.GIT_DIR,
			elsewhere.GIT_DIR,
		]);
	});

	// Windows reads a variable's name in any case, so git takes Git_Dir as GIT_DIR there.
	it("drops git's repository variables in any spelling", async () => {
		const { started, start } = recorder();
		const ctx = context(profile, start, { ...optedIn, Git_Dir: elsewhere.GIT_DIR });
		await everyChild(ctx);
		expect(gitVars(ctx.env)).toEqual([]);
		expect(started.flatMap(({ options }) => gitVars(options?.env))).toEqual([]);
	});

	// A copy of the library whose root's node_modules/.bin holds programs named node, git and pnpm,
	// first on the parent's PATH, and what a step's children would reach of them: each child's env
	// and ctx.env as Node's spawn and resolvePnpm read them, and the pnpm ctx.pnpm starts. `called`
	// is what the children reach whose call sets that PATH in its own env.
	async function plantedChildren(changes: readonly LibraryChange[] = []) {
		const copied = mutatedLibrary(tmp, changes);
		const bin = path.join(
			path.dirname(fileURLToPath(copied("package.json"))),
			"node_modules",
			".bin",
		);
		plantTools(bin);
		// pnpm as its installer lays it out, last on PATH: a machine's own PATH may hold only shims.
		const home = path.join(tmp, "pnpm-home");
		const scripts = path.join(home, "node_modules", "pnpm", "bin");
		mkdirSync(scripts, { recursive: true });
		writeFileSync(path.join(scripts, "pnpm.mjs"), "");
		const env = plantedPath(bin);
		env.PATH = [env.PATH, home].join(path.delimiter);
		const { context: make } = (await import(copied("tools/verify/lib/context.ts"))) as Context;
		const { started, start } = recorder();
		const taken: (RunOptions | undefined)[] = [];
		const take = async (_invocation: Invocation, options?: RunOptions) => {
			taken.push(options);
			return { code: 0, stdout: "", stderr: "" };
		};
		const ctx = make(profile, start, env, undefined, take);
		await ctx.run("git", ["--version"]);
		await ctx.node(["--version"]);
		await ctx.pnpm(["--version"]);
		await ctx.run("node", ["--version"], { env: ctx.env });
		await ctx.capture("git", ["--version"]);
		const envs = [...started, ...taken.map((options) => ({ options }))].map(
			({ options }) => options?.env ?? {},
		);
		const reached = [...envs, ctx.env].map((env) => reachedIn(bin, env, tmp));
		const pnpm = started[2]?.invocation;
		const planted = [pnpm?.command, pnpm?.args[0]].some((file) =>
			path
				.resolve(file ?? "")
				.toLowerCase()
				.startsWith(bin.toLowerCase()),
		);
		const call = { env: { PATH: env.PATH } };
		const [ran, took] = [started.length, taken.length];
		await ctx.run("git", ["--version"], call);
		await ctx.node(["--version"], call);
		await ctx.pnpm(["--version"], call);
		await ctx.capture("git", ["--version"], call);
		const calledEnvs = [
			...started.slice(ran),
			...taken.slice(took).map((options) => ({ options })),
		];
		const called = calledEnvs.map(({ options }) => reachedIn(bin, options?.env ?? {}, tmp));
		return { reached, planted, called };
	}

	it("starts no child of a step on a node, git or pnpm in the root's node_modules/.bin", async () => {
		const { reached, planted, called } = await plantedChildren();
		expect(reached).toEqual(Array(6).fill([]));
		expect(planted).toBe(false);
		expect(called).toEqual(Array(4).fill([]));
	});

	it("starts a step's children on the root's node, git and pnpm once PATH is handed on as given", async () => {
		const file = "tools/verify/lib/context.ts";
		const { reached, planted, called } = await plantedChildren([
			{ file, from: "absolutePathOnly(given, undefined, root)", to: "given" },
		]);
		expect(reached).toEqual(Array(6).fill(PLANTED));
		expect(planted).toBe(true);
		expect(called).toEqual(Array(4).fill(PLANTED));
	});

	it("starts the children whose call sets PATH on the root's node, git and pnpm once a call's env isn't filtered", async () => {
		const { reached, planted, called } = await plantedChildren([
			{
				file: "tools/verify/lib/context.ts",
				from: "env: outside({ ...base, ...options?.env }),",
				to: "env: { ...base, ...options?.env },",
			},
		]);
		expect(reached).toEqual(Array(6).fill([]));
		expect(planted).toBe(false);
		expect(called).toEqual(Array(4).fill(PLANTED));
	});

	// A synthetic workspace with one reserved package; its name is built here.
	const workspace = path.join(tmp, "workspace");
	const reservedDir = `spikes/x-${word()}`;
	for (const dir of ["spikes/plain", reservedDir]) {
		mkdirSync(path.join(workspace, dir), { recursive: true });
		writeFileSync(path.join(workspace, dir, "package.json"), "{}\n");
	}
	writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - spikes/*\n");
	const inWorkspace: typeof reservedTurboArgs = (args, env) =>
		reservedTurboArgs(args, env, workspace);
	// Compared whole, printed scrubbed: the filters name reserved packages.
	const same = (got: unknown, want: unknown): string => {
		const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
		return a === b ? "same" : `${scrub(a)} is not ${scrub(b)}`;
	};
	const turboRuns = async (turboArgs?: typeof reservedTurboArgs, env = optedIn) => {
		const { started, start } = recorder();
		const ctx = context(profile, start, env, turboArgs);
		await ctx.turbo(["run", "test", "--force"]);
		await ctx.turbo(["run", "build"], { env: { [RESERVED_TESTS]: undefined } });
		await ctx.turbo(["run", "test"], { env: { [RESERVED_TESTS]: "1" } });
		return started.map(({ invocation }) => invocation.args);
	};

	it("starts turbo without the reserved packages unless that call's env has the flag on", async () => {
		const off = `--filter=!./${reservedDir}`;
		expect(
			same(await turboRuns(inWorkspace), [
				["run", "test", "--force", off],
				["run", "build", off],
				["run", "test"],
			]),
		).toBe("same");
		// The default filter reads the checkout's own packages.
		const real = reservedPackageDirs(repoRoot).map((dir) => `--filter=!./${dir}`);
		const unset = { ...process.env, ...withoutReservedTests(process.env) };
		expect(
			same(await turboRuns(undefined, unset), [
				["run", "test", "--force", ...real],
				["run", "build", ...real],
				["run", "test"],
			]),
		).toBe("same");
	});

	// Mutation case: with the filter as identity, the same comparison fails.
	it("starts turbo with the reserved packages once the filter is removed", async () => {
		const identity: typeof reservedTurboArgs = (args) => [...args];
		const off = `--filter=!./${reservedDir}`;
		expect(
			same(await turboRuns(identity), [
				["run", "test", "--force", off],
				["run", "build", off],
				["run", "test"],
			]),
		).not.toBe("same");
	});

	it("takes heavyFilters from the profile, and leaves them unset without", () => {
		const gate: Profile = { ...profile, heavyFilters: (root) => [`./x/${path.basename(root)}`] };
		expect(context(gate).heavyFilters).toEqual([`./x/${path.basename(repoRoot)}`]);
		expect("heavyFilters" in context(profile)).toBe(false);
	});
});

// tools/verify/turbo.ts, the root launcher of turbo run.
describe("turbo.ts launch()", () => {
	const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "draftyak-launch-")));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const reservedDir = `spikes/x-${word("-")}`;
	for (const dir of ["spikes/plain", reservedDir]) {
		mkdirSync(path.join(root, dir), { recursive: true });
		writeFileSync(path.join(root, dir, "package.json"), "{}\n");
	}
	writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - spikes/*\n");
	const off = `--filter=!./${reservedDir}`;
	// The workspace names a passing gate hands launch(). This map also holds a reserved name, which
	// the gate's never does, so the launcher's own refusal of one shows.
	const reservedName = `x-${word("-")}`;
	const names: ReadonlyMap<string, string> = new Map([
		["pkg", "packages/pkg"],
		[reservedName, reservedDir],
	]);

	async function launched(
		argv: readonly string[],
		env: NodeJS.ProcessEnv = {},
		args?: typeof reservedTurboArgs,
		entry: typeof launch = launch,
	) {
		const started: { invocation: Invocation; options: RunOptions | undefined }[] = [];
		const resolved: string[] = [];
		const errors: string[] = [];
		const error = vi.spyOn(console, "error").mockImplementation((...parts) => {
			errors.push(parts.join(" "));
		});
		try {
			const code = await entry(argv, env, {
				root,
				run: async (invocation, options) => {
					started.push({ invocation, options });
					return 7;
				},
				resolveTurbo: (at) => {
					resolved.push(at);
					return "turbo-binary";
				},
				...(args === undefined ? {} : { args }),
				packages: names,
			});
			return { code, started, resolved, errors };
		} finally {
			error.mockRestore();
		}
	}
	const argsOf = (run: Awaited<ReturnType<typeof launched>>) =>
		run.started.map(({ invocation }) => invocation.args);

	// gitChildEnv's environment: optional locks off, and Windows' search setting on; and there the
	// empty PATH absolutePathOnly writes for a parent that has none.
	const search =
		process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1", PATH: "" } : {};

	it("adds the reserved filters after the pinned arguments, and runs turbo from the root with telemetry off", async () => {
		const run = await launched(["run", "test", "--force"], { DY_KEEP: "1", ...elsewhere });
		expect(run.code).toBe(7);
		expect(scrub(JSON.stringify(argsOf(run)))).toBe(
			scrub(JSON.stringify([["run", "test", "--force", off]])),
		);
		expect(run.started[0]?.invocation.command).toBe("turbo-binary");
		expect(run.started[0]?.options).toEqual({
			cwd: root,
			env: { DY_KEEP: "1", GIT_OPTIONAL_LOCKS: "0", ...search, ...telemetryOff },
		});
		expect(run.resolved).toEqual([root]);
	});

	it("starts turbo without git's repository variables in any spelling, and with the flag only when it is on", async () => {
		const env = { Git_Dir: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere" };
		const unset = (await launched(["run", "test"], env)).started[0]?.options?.env;
		const optedIn = { ...env, [RESERVED_TESTS]: "1" };
		const set = (await launched(["run", "test"], optedIn)).started[0]?.options?.env;
		expect([gitVars(unset), gitVars(set)]).toEqual([[], []]);
		expect([unset?.[RESERVED_TESTS], set?.[RESERVED_TESTS]]).toEqual([undefined, "1"]);
	});

	// turbo.ts with one text replaced, beside a copy of the library it loads: the mutation cases.
	async function launchWith(from: string, to: string): Promise<typeof launch> {
		const parts = readFileSync(path.join(repoRoot, "tools", "verify", "turbo.ts"), "utf8").split(
			from,
		);
		if (parts.length !== 2) throw new Error(`turbo.ts must hold ${JSON.stringify(from)} once`);
		const file = fileURLToPath(mutatedLibrary(tmp, [])("tools/verify/turbo.ts"));
		writeFileSync(file, parts.join(to));
		return ((await import(pathToFileURL(file).href)) as typeof import("./turbo.ts")).launch;
	}

	it("passes turbo git's repository variables once its env is the caller's again", async () => {
		const leaky = await launchWith(
			"...outside(gitChildEnv(env)), ...flag,",
			"...outside(env), ...flag,",
		);
		const run = await launched(["run", "test"], elsewhere, undefined, leaky);
		expect(gitVars(run.started[0]?.options?.env).toSorted()).toEqual(
			Object.keys(elsewhere).toSorted(),
		);
	});

	it("starts turbo without the flag once it isn't put back", async () => {
		const dropping = await launchWith(
			"...outside(gitChildEnv(env)), ...flag,",
			"...outside(gitChildEnv(env)),",
		);
		const run = await launched(["run", "test"], { [RESERVED_TESTS]: "1" }, undefined, dropping);
		expect(run.code).toBe(7);
		expect(run.started[0]?.options?.env?.[RESERVED_TESTS]).toBe(undefined);
	});

	// turbo starts pnpm by name, and pnpm node: with the root's node_modules/.bin first on the
	// parent's PATH, holding programs of those names, turbo's PATH leads to none of them.
	const bin = path.join(root, "node_modules", ".bin");
	plantTools(bin);

	it("starts turbo on a PATH where node, git and pnpm aren't the root's node_modules/.bin's", async () => {
		const run = await launched(["run", "test"], plantedPath(bin));
		expect(run.code).toBe(7);
		expect(reachedIn(bin, run.started[0]?.options?.env ?? {}, tmp)).toEqual([]);
	});

	it("starts turbo on the root's node, git and pnpm once PATH is handed on as given", async () => {
		const given = await launchWith("absolutePathOnly(given, undefined, deps.root)", "given");
		const run = await launched(["run", "test"], plantedPath(bin), undefined, given);
		expect(reachedIn(bin, run.started[0]?.options?.env ?? {}, tmp)).toEqual(PLANTED);
	});

	it("drops pnpm's `--` after the task, as before", async () => {
		const run = await launched(["run", "test", "--", "--force"]);
		expect(scrub(JSON.stringify(argsOf(run)))).toBe(
			scrub(JSON.stringify([["run", "test", "--force", off]])),
		);
	});

	it("keeps the reserved packages when the flag is on", async () => {
		const run = await launched(["run", "typecheck", "build"], { [RESERVED_TESTS]: "1" });
		expect(argsOf(run)).toEqual([["run", "typecheck", "build"]]);
	});

	// Every launcher call the routes make: the root scripts, CI's jobs, verify's steps and gate
	// profiles, the heavy tests; and a <package>#<task> target for a name the gate gave.
	const followed: readonly (readonly string[])[] = [
		["run", "build"],
		["run", "build", "--filter=@draftyak/hub..."],
		...[
			["--filter=./spikes/s05-desktop"],
			["--filter=./tools/verify", "--filter=!./packages/create-plugin"],
		].map((filters) => [
			...["run", "test:heavy", "--concurrency=1", "--log-order=stream", "--log-prefix=task"],
			...filters,
		]),
		[
			"run",
			"test:heavy",
			"--concurrency=1",
			"--filter=...{./packages/protocol}",
			"--filter=./plugins/x",
		],
		["run", "test", "--filter=@draftyak/verify"],
		["run", "test", "--filter=!@draftyak/verify"],
		[
			...["run", "test:heavy", "--filter=./spikes/*", "--filter=./tools/*"],
			...["--concurrency=1", "--continue=dependencies-successful"],
		],
		[
			...["run", "test:heavy", "--filter=./packages/*", "--filter=./plugins/*"],
			...["--filter=./tools/verify", "--concurrency=1", "--continue=dependencies-successful"],
			"--force",
		],
		["run", "typecheck", "--", "--force"],
		["run", "test", "--force", "--filter=!./tools/verify"],
		["run", "typecheck", "build"],
		["run", "test", "typecheck", "build", "--output-logs=errors-only"],
		["run", "test:heavy", "test:live", "test:device", "--output-logs=errors-only"],
		["run", "test", "--output-logs=none"],
		["run", "pkg#test"],
	];

	it("starts turbo for every launcher call the routes make, with the reserved filters after them", async () => {
		for (const argv of followed) {
			const run = await launched(argv);
			const passed = argv.filter((arg, index) => index !== 2 || arg !== "--");
			expect(scrub(JSON.stringify([run.code, argsOf(run)]))).toBe(
				scrub(JSON.stringify([7, [[...passed, off]]])),
			);
		}
	});

	// What the launcher doesn't pin: options that read another folder, root config or cache, change
	// what runs or only print what would run; a filter value outside the grammar; a target that isn't
	// a root task or a <package>#<task> of the gate's names; whatever follows `--`; any other command.
	const unpinned: readonly (readonly string[])[] = [
		...[
			["--cwd=../x"],
			["--cwd", "x"],
			["--root-turbo-json=x.json"],
			["--cache-dir=x"],
			["--graph"],
			["--env-mode=loose"],
			["--affected"],
			["-F", "x"],
			["--filter", "x"],
			["--filter=[HEAD^]"],
			["--filter=./../x"],
			["--filter=./a/../b"],
			["--filter=^x"],
			["--filter={./a,./b}"],
			["--filter=.\\spikes\\x"],
			["--filter=/abs"],
			["--", "--silent"],
			["--force", "--", "--exclude", "x"],
			["--", "--", "--silent"],
			["--concurrency=x"],
			["--concurrency=0"],
			["--continue"],
			["--summarize"],
			["--dry=json"],
			["--output-logs=full"],
		].map((rest) => ["run", "test", ...rest]),
		["run", "//#test"],
		["run", "web#test"],
		["run", "pkg#lint"],
		["run", `${reservedName}#test`],
		["run", "lint"],
		["run"],
		["watch", "test"],
		["--version"],
	];
	const rows = unpinned.map((argv) => [scrub(argv.join(" ")), argv] as const);

	it.each(rows)(
		"refuses each turbo argument the launcher doesn't pin before turbo is resolved (exit 2): %s",
		async (_label, argv) => {
			const run = await launched(argv);
			expect([run.code, run.started, run.resolved]).toEqual([2, [], []]);
			expect(run.errors.length).toBe(1);
			const [problem, ...usage] = run.errors[0]?.split("\n") ?? [];
			expect(usage.join("\n")).toBe(TURBO_USAGE);
			expect([problem !== "", reservedWord.test(problem ?? "")]).toEqual([true, false]);
		},
	);

	// Mutation case: launch() with a copy of reserved-tests.ts whose pin never throws still adds the
	// reserved filters, and starts turbo for every row.
	it("starts turbo with an unpinned argument once the pin is removed", async () => {
		const pin = "if (problem !== null) throw";
		const copied = mutatedLibrary(tmp, [
			{ file: "reserved-tests.ts", from: pin, to: "if (false) throw" },
		]);
		const loaded = (await import(
			copied("reserved-tests.ts")
		)) as typeof import("../../reserved-tests.ts");
		for (const [label, argv] of rows) {
			const run = await launched(argv, {}, loaded.reservedTurboArgs);
			expect([label, run.code, argsOf(run)[0]?.includes(off)]).toEqual([label, 7, true]);
		}
	});

	// bash and cmd pass pnpm's `--` on, PowerShell drops it: the pin reads both argv shapes alike. A
	// backslash in a filter is refused on every platform.
	it("pins the same arguments with or without pnpm's --", async () => {
		const bash = await launched(["run", "test", "--", "--force"]);
		const powershell = await launched(["run", "test", "--force"]);
		expect([bash.code, powershell.code]).toEqual([7, 7]);
		const want = scrub(JSON.stringify([["run", "test", "--force", off]]));
		expect([
			scrub(JSON.stringify(argsOf(bash))),
			scrub(JSON.stringify(argsOf(powershell))),
		]).toEqual([want, want]);
		for (const shape of [["--"], []]) {
			const run = await launched(["run", "test", ...shape, "--filter=.\\spikes\\x"]);
			expect([run.code, run.started]).toEqual([2, []]);
		}
	});

	it.each([[["watch", "test"]], [["test"]], [[]]])(
		"refuses %j before turbo is resolved (exit 2)",
		async (argv) => {
			const run = await launched(argv);
			expect([run.code, run.started, run.resolved]).toEqual([2, [], []]);
			expect(run.errors[0]).toMatch(
				/^only turbo run and turbo telemetry disable go through here\nusage: /,
			);
		},
	);

	// The documented one-time setup: it changes turbo's own setting and runs no task, so it gets no
	// reserved filter.
	it("runs turbo telemetry disable with telemetry off and no reserved filter", async () => {
		const run = await launched(["telemetry", "disable"], { DY_KEEP: "1" });
		expect([run.code, argsOf(run), run.resolved]).toEqual([7, [["telemetry", "disable"]], [root]]);
		expect(run.started[0]?.options).toEqual({
			cwd: root,
			env: { DY_KEEP: "1", GIT_OPTIONAL_LOCKS: "0", ...search, ...telemetryOff },
		});
	});

	it.each([
		[["telemetry"]],
		[["telemetry", "enable"]],
		[["telemetry", "status"]],
		[["telemetry", "disable", "x"]],
	])("refuses %j, telemetry with anything but disable (exit 2)", async (argv) => {
		const run = await launched(argv);
		expect([run.code, run.started, run.resolved]).toEqual([2, [], []]);
		expect(run.errors[0]).toMatch(
			/^only turbo run and turbo telemetry disable go through here\nusage: /,
		);
	});

	// Mutation case: launch() with a copy of reserved-tests.ts that takes only turbo run refuses the
	// documented command again.
	it("refuses telemetry disable once its form is left out", async () => {
		const form = 'if (args.length === 2 && args[0] === "telemetry" && args[1] === "disable")';
		const copied = mutatedLibrary(tmp, [
			{ file: "reserved-tests.ts", from: form, to: "if (false)" },
		]);
		const loaded = (await import(
			copied("reserved-tests.ts")
		)) as typeof import("../../reserved-tests.ts");
		const run = await launched(["telemetry", "disable"], {}, loaded.reservedTurboArgs);
		expect([run.code, run.started, run.resolved]).toEqual([2, [], []]);
	});

	it("refuses a flag value other than 1 before turbo is resolved (exit 2)", async () => {
		const run = await launched(["run", "test"], { [RESERVED_TESTS]: "true" });
		expect([run.code, run.started, run.resolved]).toEqual([2, [], []]);
		expect(run.errors).toEqual([
			`${RESERVED_TESTS} must be unset (off) or exactly 1 (on), not "true"`,
		]);
	});

	// Mutation case: with the filter as identity, the spy sees no filter.
	it("starts turbo with the reserved packages once the filter is removed", async () => {
		const run = await launched(["run", "test"], {}, (args) => [...args]);
		expect(argsOf(run).flat().includes(off)).toBe(false);
		expect((await launched(["run", "test"])).started[0]?.invocation.args.includes(off)).toBe(true);
	});
});

function lifecycleRows(lines: readonly string[]): Record<string, unknown>[] {
	return lines
		.filter((line) => line.startsWith("verify: child "))
		.map((line) => JSON.parse(line.slice("verify: child ".length)));
}

describe("direct child lifecycle reporting", () => {
	it("reports fresh capture events without replaying cached-looking child text or private inputs", async () => {
		const result = await verify(["--profile", "capture"]);
		expect(result.code).toBe(0);
		expect(result.lines.at(-1)).toBe("verify: 1/1 steps passed");
		const rows = lifecycleRows(result.lines);
		const starts = rows.filter((row) => row.event === "start");
		expect(starts).toHaveLength(2);
		expect(new Set(starts.map((row) => row.invocationId)).size).toBe(2);
		for (const start of starts) {
			expect(start.invocationId).toMatch(
				/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
			);
			const events = rows.filter((row) => row.invocationId === start.invocationId);
			expect(events.map((row) => row.event)).toEqual(["start", "spawn", "exit", "close"]);
			for (const row of events) {
				expect(Object.keys(row)).toEqual([
					"version",
					"profile",
					"step",
					"kind",
					"event",
					"invocationId",
					"pid",
					"code",
					"signal",
					"errorCode",
				]);
				expect(row).toMatchObject({
					version: 1,
					profile: "capture",
					step: "capture-child",
					kind: "capture",
					signal: null,
					errorCode: null,
				});
			}
			const spawned = events[1];
			expect(Number.isSafeInteger(spawned?.pid)).toBe(true);
			expect(spawned?.pid).toBeGreaterThan(0);
			expect(events[2]).toMatchObject({ pid: spawned?.pid, code: 0 });
			expect(events[3]).toMatchObject({ pid: spawned?.pid, code: 0 });
		}
		expect(result.lines.join("\n")).not.toMatch(
			/CACHEHIT|REPLAYED|private-argv|private-env|private-cwd|private-message|private-stderr/,
		);
	});

	it("retains close metadata and fails safely after a synchronous caller observer throws", async () => {
		const result = await verify(["--profile", "observer-failure"]);
		expect(result.code).toBe(1);
		expect(result.lines.at(-1)).toBe("verify: 0/1 steps passed");
		const rows = lifecycleRows(result.lines);
		expect(rows.map((row) => row.event)).toEqual(["start", "spawn", "exit", "close"]);
		expect(new Set(rows.map((row) => row.invocationId)).size).toBe(1);
		for (const row of rows)
			expect(row).toMatchObject({
				profile: "observer-failure",
				step: "observer-failure",
				kind: "capture",
			});
		expect(rows.at(-1)).toMatchObject({ code: 0, signal: null, errorCode: null });
		const close = result.lines.findIndex(
			(line) =>
				line.startsWith("verify: child ") &&
				JSON.parse(line.slice("verify: child ".length)).event === "close",
		);
		const failed = result.lines.findIndex(
			(line) => line.includes("failed in") && line.includes("Child lifecycle observer failed"),
		);
		expect(close).toBeGreaterThanOrEqual(0);
		expect(failed).toBeGreaterThan(close);
		expect(result.lines.join("\n")).not.toMatch(/CACHEHIT|REPLAYED|private-observer-message/);
	});

	it("reports the active step and keeps the existing environment inheritance", async () => {
		const result = await verify(["--profile", "env"]);
		expect(result.code).toBe(0);
		expect(lifecycleRows(result.lines)).toHaveLength(4);
		for (const row of lifecycleRows(result.lines))
			expect(row).toMatchObject({ profile: "env", step: "env", kind: "node" });
	});

	it.each<{ args: readonly string[]; expected: string }>([
		{ args: ["run", "test", "--filter=@draftyak/verify"], expected: "test/verify" },
		{ args: ["run", "test", "--filter=!@draftyak/verify"], expected: "test/remaining" },
		{ args: ["run", "test", "--filter=@draftyak/verify", "private-argv"], expected: "turbo" },
		{ args: ["run", "test", "--filter=other"], expected: "turbo" },
	])("labels only the exact direct test partition $expected", ({ args, expected }) => {
		expect(directInvocationKind("turbo", "test", args)).toBe(expected);
		expect(directInvocationKind("turbo", "build", args)).toBe("turbo");
		expect(directInvocationKind("node", "test", args)).toBe("node");
	});

	it.each([
		["--filter=@draftyak/verify", "test/verify"],
		["--filter=!@draftyak/verify", "test/remaining"],
	])(
		"labels the turbo child of %s by the step's own arguments, not the launcher's",
		async (filter, kind) => {
			const lines: string[] = [];
			const log = vi.spyOn(console, "log").mockImplementation((line) => {
				lines.push(String(line));
			});
			let given: readonly string[] = [];
			const start = async ({ args }: Invocation, options?: RunOptions): Promise<number> => {
				given = args;
				const invocationId = "00000000-0000-4000-8000-000000000001";
				options?.onLifecycle?.({ invocationId, pid: null, type: "start" });
				return 0;
			};
			const profile: Profile = { name: "cheap", description: "", select: () => [] };
			const launcher = (args: readonly string[]) => [...args, "--filter=!./left-out"];
			try {
				const ctx = context(profile, start, {}, launcher, undefined, () => "test");
				await ctx.turbo(["run", "test", filter]);
			} finally {
				log.mockRestore();
			}
			expect(given).toEqual(["run", "test", filter, "--filter=!./left-out"]);
			expect(lifecycleRows(lines)).toMatchObject([{ profile: "cheap", step: "test", kind }]);
		},
	);

	it("projects raw lifecycle scalars and excludes extra output/error fields", () => {
		const identity = { invocationId: "00000000-0000-4000-8000-000000000001", pid: 1234 };
		const extra = {
			stdout: "CACHEHIT/REPLAYED",
			args: ["private-argv"],
			env: "private-env",
			cwd: "private-cwd",
			message: "private-message",
		};
		const signalled: ChildLifecycleEvent = {
			...identity,
			type: "exit",
			code: null,
			signal: "SIGTERM",
			...extra,
		};
		const events: ChildLifecycleEvent[] = [
			signalled,
			{ ...identity, type: "close", code: 7, signal: null, ...extra },
			{ ...identity, type: "error", errorCode: "ENOENT", ...extra },
		];
		const rows = events.map((event) =>
			JSON.parse(
				childLifecycleLine("windows-tests", "test", "test/verify", event).slice(
					"verify: child ".length,
				),
			),
		);
		expect(rows[0]).toMatchObject({ code: null, signal: "SIGTERM", errorCode: null });
		expect(rows[1]).toMatchObject({ code: 7, signal: null, errorCode: null });
		expect(rows[2]).toMatchObject({ code: null, signal: null, errorCode: "ENOENT" });
		expect(JSON.stringify(rows)).not.toMatch(/CACHEHIT|REPLAYED|private-/);
		expect(
			JSON.parse(
				childLifecycleLine("private-profile\n", "private-step\n", "run", signalled).slice(
					"verify: child ".length,
				),
			),
		).toMatchObject({ profile: "other", step: "other" });
	});
});
