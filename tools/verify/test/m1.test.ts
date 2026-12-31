import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { RESERVED_TESTS } from "../../../reserved-tests.ts";
import { acquireBenchLock } from "../../../spikes/kit/lock.ts";
import { ALLOWED_CRATES } from "../lib/allowed.ts";
import {
	loadProfiles,
	loadSteps,
	type Step,
	type StepContext,
	type StepOutcome,
} from "../lib/registry.ts";
import type { Captured, RunOptions } from "../lib/spawn.ts";
import {
	benchLockWait,
	checkPrerequisites,
	heavy,
	heavyFilters,
	m1Profile,
} from "../profiles/m1.ts";
import { crateManifests, findCargoDeny, step as rust } from "../steps/rust.ts";

const here = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(tmpdir(), "draftyak-m1-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const exe = process.platform === "win32" ? ".exe" : "";

function write(file: string, text = ""): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}

let roots = 0;
function fakeRoot(files: Record<string, string> = {}): string {
	const root = path.join(tmp, `root-${++roots}`);
	const all = {
		".node-version": process.versions.node,
		"rust-toolchain.toml": '[toolchain]\nchannel = "1.95.0"\n',
		"tools/verify/package.json": "{}",
		...files,
	};
	for (const [file, text] of Object.entries(all)) write(path.join(root, file), text);
	return root;
}

// Empty stand-ins for the tools, found on PATH by name; capture() answers by that name.
function fakeBin(name: string, tools: readonly string[]): string {
	const bin = path.join(tmp, name);
	for (const tool of tools) write(path.join(bin, `${tool}${exe}`));
	return bin;
}

interface Call {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
}

// capture() answers "<tool> <first argument>" first, then "<tool>"; run() exits with the code
// given for "<tool> <first argument>", else 0.
function context(
	root: string,
	env: NodeJS.ProcessEnv,
	answers: Record<string, string> = {},
	codes: Record<string, number> = {},
): { ctx: StepContext; calls: Call[] } {
	const calls: Call[] = [];
	const name = (command: string): string => path.parse(command).name;
	const capture = async (command: string, args: readonly string[]): Promise<Captured> => {
		const stdout = answers[`${name(command)} ${args[0]}`] ?? answers[name(command)];
		return { code: stdout === undefined ? 1 : 0, stdout: stdout ?? "", stderr: "" };
	};
	const run = async (command: string, args: readonly string[], options?: RunOptions) => {
		calls.push({ command: name(command), args, cwd: options?.cwd });
		return codes[`${name(command)} ${args[0]}`] ?? 0;
	};
	const never = async (): Promise<number> => 1;
	const ctx: StepContext = {
		root,
		env,
		profile: "m1",
		run,
		capture,
		node: never,
		pnpm: never,
		turbo: never,
		biome: never,
	};
	return { ctx, calls };
}

async function quietly<T>(work: () => Promise<T>): Promise<{ result: T; output: string }> {
	const lines: string[] = [];
	const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error")];
	for (const spy of spies) spy.mockImplementation((...parts) => lines.push(parts.join(" ")));
	try {
		return { result: await work(), output: lines.join("\n") };
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

async function runAll(plan: readonly Step[], ctx: StepContext): Promise<StepOutcome[]> {
	const outcomes: StepOutcome[] = [];
	for (const step of plan) outcomes.push(await step.run(ctx));
	return outcomes;
}

const versions = {
	cargo: "cargo 1.95.0 (f2d3ce0bd 2026-03-21)",
	"cargo-deny": "cargo-deny 0.20.2",
	uvx: "uvx 0.13.1 (62faed335 2026-10-13 x86_64-pc-windows-msvc)",
};
const steps = await loadSteps(path.join(here, "steps"));
const lock = path.join(tmp, "bench.lock");

describe("verify:m1", () => {
	it("lists rust in the default and m1 profiles, and only rust in the rust and desktop-app profiles", async () => {
		const profiles = await loadProfiles(path.join(here, "profiles"));
		const names = (profile: string): string[] =>
			(profiles.find((each) => each.name === profile)?.select(steps) ?? []).map((s) => s.name);
		expect(["default", "m1"].map((profile) => names(profile).includes("rust"))).toEqual([
			true,
			true,
		]);
		expect(names("rust")).toEqual(["rust"]);
		expect(names("desktop-app")).toEqual(["rust"]);
	});

	it("checks prerequisites, waits for the bench lock, then the default steps, heavy tests and adr", () => {
		const known = ["bench-lock", "lint", "typecheck", "test", "rust", "build", "test:heavy", "adr"];
		const names = m1Profile()
			.select(steps)
			.map((step) => step.name);
		expect(names.slice(0, 2)).toEqual(["prerequisites", "bench-lock"]);
		expect(names.filter((name) => known.includes(name))).toEqual([
			"bench-lock",
			"lint",
			"typecheck",
			"test",
			"bench-lock",
			"rust",
			"build",
			"bench-lock",
			"test:heavy",
			"adr",
		]);
	});

	it("names each missing tool, warns about cargo-deny and skips every later step", async () => {
		const plan = m1Profile({ path: lock, timeoutMs: 1_000 }).select(steps);
		const { ctx } = context(fakeRoot(), {});
		const { result, output } = await quietly(() => runAll(plan, ctx));
		expect(result[0]).toEqual({ status: "failed", reason: "missing cargo, uv" });
		const skipped = { status: "skipped", reason: "prerequisites missing" };
		expect(result.slice(1)).toEqual(result.slice(1).map(() => skipped));
		expect(result.length).toBeGreaterThan(5);
		expect(output).toMatch(/ok +node +\d+\.\d+\.\d+, as \.node-version pins/);
		expect(output).toMatch(/missing +cargo +not found on PATH: install Rust with rustup/);
		expect(output).toMatch(/warn +cargo-deny +not on PATH or at DRAFTYAK_CARGO_DENY/);
		expect(output).toMatch(/missing +uv +not found on PATH, in the WinGet folder or DRAFTYAK_UV/);
		expect(existsSync(lock)).toBe(false);
	});

	it("passes with the pinned cargo and uv, and warns about other versions", async () => {
		const root = fakeRoot();
		const deny = path.join(fakeBin("deny-bin", ["cargo-deny"]), `cargo-deny${exe}`);
		const env = { PATH: fakeBin("bin-ok", ["cargo", "uvx"]), DRAFTYAK_CARGO_DENY: deny };
		expect(await checkPrerequisites(root, context(root, env, versions).ctx.capture, env)).toEqual([
			expect.objectContaining({ name: "node", state: "ok" }),
			expect.objectContaining({
				name: "cargo",
				state: "ok",
				detail: expect.stringMatching(/^1\.95\.0 at /),
			}),
			expect.objectContaining({ name: "cargo-deny", state: "ok", detail: `0.20.2 at ${deny}` }),
			expect.objectContaining({ name: "uv", state: "ok" }),
		]);
		const older = {
			...versions,
			cargo: "cargo 1.94.1 (x 2026-02-01)",
			"cargo-deny": "cargo-deny 0.19.0",
		};
		const checks = await checkPrerequisites(root, context(root, env, older).ctx.capture, env);
		expect(checks.filter((check) => check.state !== "ok")).toEqual([
			expect.objectContaining({
				name: "cargo",
				state: "warn",
				detail: expect.stringMatching(/^1\.94\.1 at .*; rust-toolchain\.toml pins 1\.95\.0$/),
			}),
			expect.objectContaining({
				name: "cargo-deny",
				state: "warn",
				detail: expect.stringMatching(/; CI pins 0\.20\.2$/),
			}),
		]);
		const gone = { ...env, DRAFTYAK_CARGO_DENY: path.join(tmp, "nowhere", "cargo-deny") };
		const misconfigured = await checkPrerequisites(
			root,
			context(root, gone, versions).ctx.capture,
			gone,
		);
		expect(misconfigured.find((check) => check.name === "cargo-deny")).toMatchObject({
			state: "missing",
			detail: expect.stringContaining("which doesn't exist"),
		});
	});

	it("waits while a test holds the bench lock, names the holder and gives up after its timeout", async () => {
		const root = fakeRoot();
		const env = { PATH: fakeBin("bin-lock", ["cargo", "uvx"]) };
		const { ctx } = context(root, env, versions);
		const held = await acquireBenchLock({ path: lock, label: "s01 benchmark", idle: false });
		const holder = `s01 benchmark (pid ${process.pid}, since `;
		try {
			const wait = benchLockWait({ path: lock, timeoutMs: 1_000, pollMs: 50 });
			const started = performance.now();
			const { result, output } = await quietly(() => wait.run(ctx));
			expect(performance.now() - started).toBeLessThan(10_000);
			expect(result).toMatchObject({ status: "failed" });
			const reason = (result as { reason: string }).reason;
			expect(reason).toMatch(/ still holds the bench lock after 1 s; rerun once it is done$/);
			expect(reason.startsWith(holder)).toBe(true);
			expect(output).toContain(`verify:m1: waiting up to 1 s for ${holder}`);

			const plan = m1Profile({ path: lock, timeoutMs: 300, pollMs: 50 }).select(steps);
			const outcomes = await quietly(() => runAll(plan, ctx));
			expect(outcomes.result.slice(0, 2).map((outcome) => outcome.status)).toEqual([
				"passed",
				"failed",
			]);
			const skipped = { status: "skipped", reason: "the bench lock is held" };
			expect(outcomes.result.slice(2)).toEqual(outcomes.result.slice(2).map(() => skipped));
		} finally {
			held.release();
		}
		const free = await quietly(() => benchLockWait({ path: lock, timeoutMs: 1_000 }).run(ctx));
		expect(free.result).toEqual({ status: "passed" });
		expect(free.output).toContain("verify:m1: the bench lock is free");
		expect(existsSync(`${lock}.owner`)).toBe(false);
	});

	it("waits again right before the rust step and the heavy tests", async () => {
		const root = fakeRoot();
		const { ctx } = context(root, { PATH: fakeBin("bin-again", ["cargo", "uvx"]) }, versions);
		const plan = m1Profile({ path: lock, timeoutMs: 300, pollMs: 50 }).select(steps);
		const names = plan.map((step) => step.name);
		const beforeRust = names.indexOf("rust") - 1;
		// The reserved step stands between the second wait and the heavy tests.
		const beforeHeavy = names.indexOf("test:heavy") - 2;
		expect([names[beforeRust], ...names.slice(beforeHeavy, beforeHeavy + 2)]).toEqual([
			"bench-lock",
			"bench-lock",
			"reserved",
		]);
		const start = await quietly(() => runAll(plan.slice(0, 2), ctx));
		expect(start.result).toEqual([{ status: "passed" }, { status: "passed" }]);
		// An M0 benchmark takes the lock while the default steps run.
		const held = await acquireBenchLock({ path: lock, label: "s02 benchmark", idle: false });
		try {
			const { result } = await quietly(() => runAll(plan.slice(beforeRust), ctx));
			expect(result[0]).toMatchObject({
				status: "failed",
				reason: expect.stringMatching(/^s02 benchmark \(pid \d+, since .+\) still holds the /),
			});
			const skipped = { status: "skipped", reason: "the bench lock is held" };
			expect(result.slice(1)).toEqual(result.slice(1).map(() => skipped));
			expect(result.length).toBeGreaterThan(4);
		} finally {
			held.release();
		}
	});

	it("runs heavy suites one at a time with strict skips, for folders that exist", async () => {
		const turbo: { args: readonly string[]; options?: RunOptions }[] = [];
		const record = (root: string): StepContext => ({
			...context(root, {}).ctx,
			turbo: async (args, options) => {
				turbo.push({ args, options });
				return 0;
			},
		});
		const withPackages = fakeRoot({ "packages/protocol/package.json": "{}" });
		expect(await heavy.run(record(withPackages))).toEqual({ status: "passed" });
		expect(await heavy.run(record(fakeRoot()))).toEqual({ status: "passed" });
		const tail = ["--concurrency=1", "--continue=dependencies-successful"];
		// Without DRAFTYAK_RESERVED_TESTS: verify's reserved step runs those suites.
		const options = { env: { DRAFTYAK_STRICT_SKIPS: "1", [RESERVED_TESTS]: undefined } };
		expect(turbo).toStrictEqual([
			{
				args: ["run", "test:heavy", "--filter=./packages/*", "--filter=./tools/verify", ...tail],
				options,
			},
			{ args: ["run", "test:heavy", "--filter=./tools/verify", ...tail], options },
		]);
	});

	// verify sets ctx.heavyFilters from the profile, for the heavy step and the reserved step.
	it("shares its heavy selection with the reserved step, which is incomplete without the flag", async () => {
		const root = fakeRoot({ "packages/protocol/package.json": "{}" });
		expect(m1Profile().heavyFilters).toBe(heavyFilters);
		expect(heavyFilters(root)).toEqual(["./packages/*", "./tools/verify"]);
		const runs: (readonly string[])[] = [];
		const ctx: StepContext = {
			...context(root, {}).ctx,
			heavyFilters: ["./tools/verify"],
			turbo: async (args) => {
				runs.push(args);
				return 0;
			},
		};
		expect(await heavy.run(ctx)).toEqual({ status: "passed" });
		expect(runs.map((args) => args.filter((arg) => arg.startsWith("--filter=")))).toEqual([
			["--filter=./tools/verify"],
		]);
		const steps = await loadSteps(path.join(here, "steps"));
		const reserved = steps.find((step) => step.name === "reserved");
		expect(await reserved?.run(ctx)).toMatchObject({ status: "incomplete" });
	});
});

describe("rust step", () => {
	const workspace = {
		"crates/Cargo.toml": "[workspace]\nmembers = ['draftyak-protocol']\n",
		"crates/draftyak-protocol/Cargo.toml": "[package]\nname = 'draftyak-protocol'\n",
	};
	const withProfile = (ctx: StepContext, profile: string): StepContext => ({ ...ctx, profile });
	// A test target in a member's folder, as cargo metadata lists it.
	const target = (file: string, extra: object = {}) => ({
		name: path.basename(file, ".rs"),
		kind: ["test"],
		src_path: file,
		test: true,
		...extra,
	});
	type Targets = Readonly<Record<string, readonly ReturnType<typeof target>[]>>;
	// cargo metadata --no-deps for a workspace with these members, rooted at crates/ by default.
	const metadata = (
		root: string,
		members: readonly string[],
		at = "crates",
		targets: Targets = {},
	): string =>
		JSON.stringify({
			workspace_root: path.join(root, at),
			packages: members.map((dir) => ({
				manifest_path: path.join(root, dir, "Cargo.toml"),
				targets: (targets[dir] ?? []).map((each) => ({
					...each,
					src_path: path.join(root, dir, each.src_path),
				})),
			})),
		});
	const answers = (
		root: string,
		members = ["crates/draftyak-protocol"],
		targets: Targets = {},
	) => ({
		"cargo metadata": metadata(root, members, "crates", targets),
		"cargo-deny": "cargo-deny 0.20.2",
	});
	const cargoCalls = (root: string): Call[] =>
		[
			["fmt", "--all", "--check"],
			["clippy", "--workspace", "--all-targets", "--locked", "--", "-D", "warnings"],
			["test", "--workspace", "--locked"],
		].map((args) => ({ command: "cargo", args, cwd: path.join(root, "crates") }));

	it("passes with a note when there's no Cargo.toml under crates/", async () => {
		const { ctx, calls } = context(fakeRoot({ "crates/README.md": "" }), {});
		const { result, output } = await quietly(() => rust.run(ctx));
		expect(result).toEqual({ status: "passed" });
		expect(output).toBe("rust: no Cargo workspaces under crates/");
		expect(calls).toEqual([]);
	});

	it("finds every Cargo.toml under crates/, but not in target/ or hidden folders", () => {
		const root = fakeRoot({
			...workspace,
			"crates/target/debug/build/x/Cargo.toml": "[workspace]\n",
			"crates/.cache/Cargo.toml": "[workspace]\n",
			"crates/other/Cargo.toml": "[package]\nname = 'other'\n",
		});
		expect(crateManifests(root)).toEqual([
			"crates/Cargo.toml",
			"crates/draftyak-protocol/Cargo.toml",
			"crates/other/Cargo.toml",
		]);
	});

	it("checks crates/ whether its manifest says [ workspace ], workspace.members or [package]", async () => {
		const bin = fakeBin("bin-forms", ["cargo"]);
		const forms: [string, Record<string, string>, string[]][] = [
			["[ workspace ]\nmembers = ['a']\n", { "crates/a/Cargo.toml": "[package]\n" }, ["crates/a"]],
			["workspace.members = ['a']\n", { "crates/a/Cargo.toml": "[package]\n" }, ["crates/a"]],
			["[package]\nname = 'one'\n", {}, ["crates"]],
		];
		for (const [manifest, members, ids] of forms) {
			const root = fakeRoot({ "crates/Cargo.toml": manifest, ...members });
			const { ctx, calls } = context(root, { PATH: bin }, answers(root, ids));
			expect((await quietly(() => rust.run(ctx))).result).toEqual({ status: "passed" });
			expect(calls).toEqual(cargoCalls(root));
		}
	});

	it("fails, in every profile, on Cargo.toml files under crates/ without crates/Cargo.toml", async () => {
		const { ctx, calls } = context(fakeRoot({ "crates/a/Cargo.toml": "[package]\n" }), {});
		const outcomes = await Promise.all(
			["default", "m1", "rust"].map((profile) => rust.run(withProfile(ctx, profile))),
		);
		const reason = "no crates/Cargo.toml, the workspace root, for crates/a/Cargo.toml";
		expect(outcomes).toEqual(outcomes.map(() => ({ status: "failed", reason })));
		expect(calls).toEqual([]);
	});

	it("fails on a test file that cargo test would leave out", async () => {
		const crate = "crates/draftyak-protocol";
		const root = fakeRoot({
			...workspace,
			[`${crate}/tests/found.rs`]: "",
			[`${crate}/tests/folder/main.rs`]: "",
			[`${crate}/tests/support/mod.rs`]: "",
			[`${crate}/tests/data.json`]: "",
		});
		const env = { PATH: fakeBin("bin-untested", ["cargo"]) };
		const found = target("tests/found.rs");
		const folder = target("tests/folder/main.rs", { name: "folder" });
		const outcome = async (...targets: ReturnType<typeof target>[]) => {
			const { ctx, calls } = context(root, env, answers(root, [crate], { [crate]: targets }));
			const { result } = await quietly(() => rust.run(ctx));
			return { result, calls: calls.length };
		};
		const passed = { result: { status: "passed" }, calls: 3 };
		expect(await outcome(found, folder)).toEqual(passed);
		const library = target("src/lib.rs", { name: "protocol", kind: ["lib"], test: false });
		expect(await outcome(found, folder, library)).toEqual(passed);
		const left = (...files: string[]) => ({
			result: {
				status: "failed",
				reason: `no check runs these test files: ${files.map((file) => `${crate}/${file}`).join(", ")}; the desktop app's belong in appTests, and in askedTests if they have ignored tests, in tools/verify/steps/rust.ts`,
			},
			calls: 0,
		});
		expect(await outcome(found)).toEqual(left("tests/folder/main.rs"));
		expect(await outcome({ ...found, test: false }, folder)).toEqual(left("tests/found.rs"));
		const gated = { ...found, "required-features": ["slow"] };
		expect(await outcome(gated, folder)).toEqual(left("tests/found.rs"));
		const elsewhere = target("checks/other.rs", { test: false });
		expect(await outcome(found, folder, elsewhere)).toEqual(left("checks/other.rs"));
	});

	it("names a test file that isn't on disk from the checkout's real folder, so a link above it is fine", async () => {
		const root = path.join(tmp, "linked");
		symlinkSync(fakeRoot(workspace), root, "junction");
		const crate = "crates/draftyak-protocol";
		const targets = { [crate]: [target("checks/gone.rs", { test: false })] };
		const env = { PATH: fakeBin("bin-linked", ["cargo"]) };
		const { ctx } = context(root, env, answers(root, [crate], targets));
		expect((await quietly(() => rust.run(ctx))).result).toEqual({
			status: "failed",
			reason: expect.stringMatching(
				/^no check runs these test files: crates\/draftyak-protocol\/checks\/gone\.rs; /,
			),
		});
	});

	it("fails on a Cargo.toml under crates/ that isn't a member, or a root above crates/", async () => {
		const root = fakeRoot({ ...workspace, "crates/b/Cargo.toml": "[package]\nname = 'b'\n" });
		const env = { PATH: fakeBin("bin-stray", ["cargo"]) };
		const stray = context(root, env, answers(root));
		expect(await rust.run(stray.ctx)).toEqual({
			status: "failed",
			reason:
				"not members of the crates/ workspace, so nothing builds or tests them: crates/b/Cargo.toml",
		});
		expect(stray.calls).toEqual([]);
		const plain = fakeRoot(workspace);
		const above = context(plain, env, {
			"cargo metadata": metadata(plain, ["crates/draftyak-protocol"], "."),
		});
		expect(await rust.run(above.ctx)).toMatchObject({
			status: "failed",
			reason: expect.stringMatching(/^crates\/Cargo\.toml belongs to the workspace at .+; it must/),
		});
	});

	it("skips without cargo in pnpm verify, and fails without it in verify:m1 and the rust profile", async () => {
		const { ctx } = context(fakeRoot(workspace), {});
		const outcomes = await Promise.all(
			["default", "m0", "m1", "rust"].map((profile) => rust.run(withProfile(ctx, profile))),
		);
		expect(outcomes.map((outcome) => outcome.status)).toEqual([
			"skipped",
			"skipped",
			"failed",
			"failed",
		]);
		expect(outcomes[2]).toMatchObject({
			reason: expect.stringContaining("cargo not found on PATH"),
		});
	});

	it("runs fmt, then cargo-deny where it's installed, then clippy and the tests, from crates/", async () => {
		const root = fakeRoot(workspace);
		const bin = fakeBin("bin-rust", ["cargo"]);
		const plain = context(root, { PATH: bin }, answers(root));
		const { result, output } = await quietly(() => rust.run(plain.ctx));
		expect(result).toEqual({ status: "passed" });
		expect(output).toContain("cargo-deny isn't on PATH or at DRAFTYAK_CARGO_DENY");
		expect(plain.calls).toEqual(cargoCalls(root));

		const deny = path.join(fakeBin("bin-deny", ["cargo-deny"]), `cargo-deny${exe}`);
		const full = context(root, { PATH: bin, DRAFTYAK_CARGO_DENY: deny }, answers(root));
		const checked = await quietly(() => rust.run(full.ctx));
		expect(checked.result).toEqual({ status: "passed" });
		expect(checked.output).toContain(`rust: cargo-deny 0.20.2 at ${deny}`);
		const [fmt, clippy, tests] = cargoCalls(root);
		const check = {
			command: "cargo-deny",
			args: ["--locked", "check"],
			cwd: path.join(root, "crates"),
		};
		expect(full.calls).toEqual([fmt, check, clippy, tests]);
	});

	it("leaves a reserved crate to the reserved proof, and its name out of the log", async () => {
		const dirs = ALLOWED_CRATES.map((crate) => crate.root.slice(0, -1));
		const names = dirs.map((dir) => path.posix.basename(dir));
		const root = fakeRoot({
			...workspace,
			...Object.fromEntries(dirs.map((dir) => [`${dir}/Cargo.toml`, "[package]\n"])),
		});
		const env = { PATH: fakeBin("bin-reserved", ["cargo"]) };
		const members = answers(root, ["crates/draftyak-protocol", ...dirs]);
		const { ctx, calls } = context(root, env, members);
		const { result, output } = await quietly(() => rust.run(ctx));
		expect(result).toEqual({ status: "passed" });
		const exclusions = names.flatMap((name) => ["--exclude", name]);
		expect(exclusions).toHaveLength(2 * ALLOWED_CRATES.length);
		expect(calls).toEqual(
			cargoCalls(root).map((call) => ({
				...call,
				args: call.args.flatMap((arg) => (arg === "--workspace" ? [arg, ...exclusions] : [arg])),
			})),
		);
		expect(output).toContain(`reserved crates left to the reserved proof: ${names.length}`);
		const failing = context(root, env, members, { "cargo test": 101 });
		const failed = await quietly(() => rust.run(failing.ctx));
		expect(failed.result).toEqual({
			status: "failed",
			reason: "cargo test --workspace --locked failed in crates (exit code 101)",
		});
		const said = [output, failed.output, JSON.stringify(failed.result)].join("\n");
		expect(names.filter((name) => said.includes(name))).toEqual([]);
	});

	it("takes DRAFTYAK_CARGO_DENY over PATH, from the repo root when relative", () => {
		const relative = `bin/cargo-deny${exe}`;
		const root = fakeRoot({ [relative]: "" });
		const onPath = fakeBin("bin-path-deny", ["cargo-deny"]);
		expect(findCargoDeny(root, { PATH: onPath, DRAFTYAK_CARGO_DENY: relative })).toEqual({
			file: path.join(root, relative),
		});
		expect(findCargoDeny(root, { PATH: onPath })).toEqual({
			file: path.join(onPath, `cargo-deny${exe}`),
		});
		expect(
			findCargoDeny(root, { PATH: onPath, DRAFTYAK_CARGO_DENY: "nowhere/cargo-deny" }),
		).toEqual({ problem: "DRAFTYAK_CARGO_DENY is nowhere/cargo-deny, which doesn't exist" });
		expect(findCargoDeny(root, {})).toEqual({ file: undefined });
	});

	it("needs cargo-deny in the rust profile, which only CI runs, and only notes it elsewhere", async () => {
		const root = fakeRoot(workspace);
		const { ctx } = context(root, { PATH: fakeBin("bin-no-deny", ["cargo"]) }, answers(root));
		const outcomes = await quietly(() =>
			Promise.all(["default", "m1", "rust"].map((profile) => rust.run(withProfile(ctx, profile)))),
		);
		expect(outcomes.result).toEqual([
			{ status: "passed" },
			{ status: "passed" },
			{
				status: "failed",
				reason: "cargo-deny not found: the rust profile needs DRAFTYAK_CARGO_DENY or PATH",
			},
		]);
	});

	it("stops at the first failing command, and fails on a DRAFTYAK_CARGO_DENY that doesn't exist", async () => {
		const root = fakeRoot(workspace);
		const env = { PATH: fakeBin("bin-fail", ["cargo"]) };
		const failing = context(root, env, answers(root), { "cargo clippy": 101 });
		expect((await quietly(() => rust.run(failing.ctx))).result).toEqual({
			status: "failed",
			reason:
				"cargo clippy --workspace --all-targets --locked -- -D warnings failed in crates (exit code 101)",
		});
		expect(failing.calls.map((call) => call.args[0])).toEqual(["fmt", "clippy"]);
		const broken = context(root, env);
		expect((await quietly(() => rust.run(broken.ctx))).result).toEqual({
			status: "failed",
			reason: "cargo metadata --no-deps --format-version 1 --locked failed in crates (exit code 1)",
		});
		expect(broken.calls).toEqual([]);
		const gone = path.join(tmp, "nowhere", "cargo-deny");
		const missing = context(root, { ...env, DRAFTYAK_CARGO_DENY: gone });
		expect(await rust.run(missing.ctx)).toEqual({
			status: "failed",
			reason: `DRAFTYAK_CARGO_DENY is ${gone}, which doesn't exist`,
		});
		expect(missing.calls).toEqual([]);
	});

	describe("with the desktop app in the workspace", () => {
		const manifest = "apps/app/src-tauri/Cargo.toml";
		const app = `--manifest-path ${manifest} --locked --offline --no-default-features --features`;
		const everywhere = [
			"cargo fmt --all --check",
			"node tools/native-dependency-policy/src/finite-policy-ci.ts",
			"cargo clippy --workspace --all-targets --locked -- -D warnings",
			"cargo test --workspace --locked",
		];
		const ordinary = [
			"turbo run build --filter=@draftyak/web --filter=@draftyak/hub",
			`cargo clippy ${app} desktop-tests --all-targets -- -D warnings`,
			`cargo clippy ${app} native-engine-tests --all-targets -- -D warnings`,
			`cargo test ${app} desktop-tests --lib --test backup --test bundled_hub --test restore --test shell_acl --test sidecar --test window_security`,
			`cargo test ${app} desktop,desktop-tests --lib`,
			`cargo test ${app} desktop --test app_start --test shutdown_hub`,
			`cargo test ${app} native-engine-tests --test approval_window`,
			`cargo build ${app} desktop --bin draftyak-desktop`,
			"node tools/fetch-node/fetch-node.mjs --version bundled",
			"node apps/app/scripts/stage-hub.ts",
		];
		// The runs with the built hub and on a desktop, those that only some systems have, and the
		// start of the app itself.
		const asked = (system: NodeJS.Platform): string[] => [
			...[
				"desktop-tests --test bundled_hub --test restore",
				"native-engine-tests --lib --test approval_window",
				...(system === "win32" ? ["desktop --test app_start"] : []),
			].map((run) => `cargo test ${app} ${run} -- --ignored --test-threads=1`),
			`${system === "linux" ? "dbus-run-session -- " : ""}node apps/app/test/e2e/native-smoke.ts`,
		];
		const shell = [...ordinary, ...asked(process.platform)];
		const native = [
			"cargo fetch --locked",
			"cargo test --workspace --exclude draftyak-protocol --locked --offline",
			...shell.filter((command) => !command.startsWith("cargo clippy ")),
		];
		const listed = [
			...["shell_acl", "window_security"].map((name) =>
				target(`tests/${name}.rs`, { "required-features": ["desktop-tests"] }),
			),
			...["app_start", "shutdown_hub"].map((name) =>
				target(`tests/${name}.rs`, { "required-features": ["desktop"] }),
			),
			target("tests/approval_window.rs", { "required-features": ["native-engine-tests"] }),
			...["backup", "bundled_hub", "restore", "sidecar"].map((name) => target(`tests/${name}.rs`)),
		];
		let fixtures = 0;
		// Runs the step and lists its commands; the one named by `failing` exits with 9. Each test
		// program lists two tests, or what `lists` has for it.
		async function checked(
			options: {
				readonly profile?: string;
				readonly system?: NodeJS.Platform;
				readonly lists?: Readonly<Record<string, string>>;
				readonly env?: NodeJS.ProcessEnv;
				readonly members?: readonly string[];
				readonly failing?: string;
				readonly targets?: readonly ReturnType<typeof target>[];
				readonly files?: Record<string, string>;
			} = {},
		) {
			const root = fakeRoot({
				...workspace,
				[manifest]: "[package]\nname = 'draftyak-desktop'\n",
				...options.files,
			});
			const bin = fakeBin(`bin-app-${++fixtures}`, ["cargo", "cargo-deny"]);
			const env = { PATH: bin, ...options.env };
			const members = options.members ?? ["crates/draftyak-protocol", "apps/app/src-tauri"];
			const targets = { "apps/app/src-tauri": options.targets ?? listed };
			const { ctx } = context(root, env, answers(root, [...members], targets));
			const commands: string[] = [];
			const passed: NodeJS.ProcessEnv[] = [];
			const record =
				(tool: string) =>
				async (args: readonly string[], given?: RunOptions): Promise<number> => {
					const shown = [
						tool,
						...args.map((arg) =>
							path.isAbsolute(arg) ? path.relative(root, arg).replaceAll("\\", "/") : arg,
						),
					].join(" ");
					commands.push(shown);
					if (tool === "node") passed.push({ ...env, ...given?.env });
					expect(given?.cwd ?? root).toBe(
						/ --workspace | --all --check$|^cargo fetch /.test(shown)
							? path.join(root, "crates")
							: root,
					);
					return shown === options.failing ? 9 : 0;
				};
			const counted = (args: readonly string[]): string =>
				args
					.slice(0, args.indexOf("--"))
					.filter((arg, index) => arg === "--lib" || args[index - 1] === "--test")
					.map((name) => `\n${options.lists?.[name] ?? "2 tests, 0 benchmarks"}\n`)
					.join("");
			const host = process.platform;
			Object.defineProperty(process, "platform", { value: options.system ?? host });
			try {
				const { result, output } = await quietly(() =>
					rust.run({
						...ctx,
						profile: options.profile ?? "rust",
						run: (command, args, given) => record(path.parse(command).name)(args, given),
						capture: async (command, args, given) =>
							args.includes("--list")
								? { code: 0, stdout: counted(args), stderr: "" }
								: ctx.capture(command, args, given),
						node: record("node"),
						turbo: record("turbo"),
					}),
				);
				return { root, bin, result, output, commands, policy: passed[0] };
			} finally {
				Object.defineProperty(process, "platform", { value: host });
			}
		}

		it("checks the approved dependencies, then the workspace, then the built page and the shell", async () => {
			const { result, commands } = await checked();
			expect(result).toEqual({ status: "passed" });
			expect(commands).toEqual([...everywhere, ...shell]);
		});

		it.each(["default", "m1"])("leaves the shell to CI in the %s profile", async (profile) => {
			const { result, commands } = await checked({ profile });
			expect(result).toEqual({ status: "passed" });
			expect(commands).toEqual(everywhere);
		});

		it.each(["win32", "darwin", "linux"] as const)(
			"asks for the tests that %s has",
			async (system) => {
				const { commands } = await checked({ system });
				expect(commands).toEqual([...everywhere, ...ordinary, ...asked(system)]);
			},
		);

		it.each([
			["--lib", "0 tests, 0 benchmarks"],
			["bundled_hub", "0 tests, 0 benchmarks"],
			["restore", "0 tests, 0 benchmarks"],
			["approval_window", "0 tests, 0 benchmarks"],
			["approval_window", "error: it never started"],
		])(
			"fails when a run that asks for ignored tests finds none in %s: %s",
			async (program, listed) => {
				const { result, output, commands } = await checked({ lists: { [program]: listed } });
				expect(result).toEqual({
					status: "failed",
					reason: expect.stringMatching(/ -- --ignored --test-threads=1 failed in apps\/app /),
				});
				expect(output).toMatch(new RegExp(`rust: .*${program}.* ran .* tests$`, "m"));
				expect(commands.at(-1)).toContain(program);
			},
		);

		it.each([...everywhere, ...shell])("stops when %s fails", async (failing) => {
			const { result, commands } = await checked({ failing });
			expect(result).toEqual({
				status: "failed",
				reason: expect.stringMatching(
					/ failed in (?:crates|apps(?:\/app)?|tools\/fetch-node) \(exit code 9\)$/,
				),
			});
			expect(commands.at(-1)).toBe(failing);
		});

		it("runs the crates' tests and the app on macOS and Windows as Linux does, without its lints", async () => {
			const { result, commands } = await checked({ profile: "desktop-app" });
			expect(result).toEqual({ status: "passed" });
			expect(commands).toEqual(native);
		});

		it.each(native)("stops the desktop-app profile when %s fails", async (failing) => {
			const { result, commands } = await checked({ profile: "desktop-app", failing });
			expect(result).toMatchObject({ status: "failed" });
			expect(commands.at(-1)).toBe(failing);
		});

		it("never passes the desktop-app profile without the app, the workspace or cargo", async () => {
			const run = async (files: Record<string, string>) =>
				rust.run(withProfile(context(fakeRoot(files), {}).ctx, "desktop-app"));
			for (const files of [{}, workspace]) {
				expect(await run(files)).toEqual({ status: "failed", reason: `no ${manifest}` });
			}
			expect(await run({ [manifest]: "[package]\n" })).toEqual({
				status: "failed",
				reason: `no crates/Cargo.toml, the workspace root, for ${manifest}`,
			});
			expect(await run({ ...workspace, [manifest]: "[package]\n" })).toEqual({
				status: "failed",
				reason: expect.stringContaining("cargo not found on PATH"),
			});
		});

		it.each(["default", "m1", "rust", "desktop-app"])(
			"fails in the %s profile on a test file of the app that no run lists",
			async (profile) => {
				const reason = (file: string): string =>
					`no check runs these test files: apps/app/src-tauri/tests/${file}; the desktop app's belong in appTests, and in askedTests if they have ignored tests, in tools/verify/steps/rust.ts`;
				const known = await checked({
					profile,
					targets: [...listed, target("tests/unlisted.rs", { "required-features": ["desktop"] })],
				});
				expect(known.result).toEqual({ status: "failed", reason: reason("unlisted.rs") });
				expect(known.commands).toEqual([]);
				const unknown = await checked({
					profile,
					files: { "apps/app/src-tauri/tests/unnamed.rs": "" },
				});
				expect(unknown.result).toEqual({ status: "failed", reason: reason("unnamed.rs") });
				expect(unknown.commands).toEqual([]);
				for (const waiting of [
					'#[test]\n#[ignore = "slow"]\n',
					"fn main() { engine::run(&[]) }\n",
				]) {
					const file = (name: string) => ({ [`apps/app/src-tauri/tests/${name}.rs`]: waiting });
					const unasked = await checked({ profile, files: file("sidecar") });
					expect(unasked.result).toEqual({ status: "failed", reason: reason("sidecar.rs") });
					expect(unasked.commands).toEqual([]);
					const asked = await checked({ profile, files: file("bundled_hub") });
					expect(asked.result).toEqual({ status: "passed" });
				}
			},
		);

		it("gives the dependency check the selected tools and nothing else it inherited", async () => {
			const home = path.join(tmp, "cargo-home");
			const { bin, policy } = await checked({
				env: {
					CARGO_HOME: home,
					HOME: tmp,
					CARGO_NET_OFFLINE: "true",
					CARGO: path.join(tmp, "another-cargo"),
					NODE_OPTIONS: "--import=./unselected.mjs",
					CARGO_REGISTRIES_CRATES_IO_INDEX: "https://registry.example.invalid",
					UNSELECTED: "1",
				},
			});
			const defined = Object.entries(policy ?? {}).filter(([, value]) => value !== undefined);
			expect(Object.fromEntries(defined)).toEqual({
				PATH: bin,
				HOME: tmp,
				CARGO: path.join(bin, `cargo${exe}`),
				CARGO_HOME: home,
				CARGO_NET_OFFLINE: "true",
				CARGO_TERM_COLOR: "never",
				NO_COLOR: "1",
				DRAFTYAK_CARGO_DENY: path.join(bin, `cargo-deny${exe}`),
			});
		});

		it("fails when the app isn't a member of the crates/ workspace", async () => {
			const { result, commands } = await checked({ members: ["crates/draftyak-protocol"] });
			expect(result).toEqual({
				status: "failed",
				reason: `not members of the crates/ workspace, so nothing builds or tests them: ${manifest}`,
			});
			expect(commands).toEqual([]);
		});
	});
});
