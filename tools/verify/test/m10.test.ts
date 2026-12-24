import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { RESERVED_TESTS, reservedPath } from "../../../reserved-tests.ts";
import { acquireBenchLock } from "../../../spikes/kit/lock.ts";
import {
	loadSteps,
	type Step,
	type StepContext,
	type StepOutcome,
	stepsFor,
} from "../lib/registry.ts";
import { capture, type RunOptions } from "../lib/spawn.ts";
import { m10Profile } from "../profiles/m10.ts";
import { type Cell, cells, gateStep, type Suite, tableProblems } from "../steps/m10.ts";

const here = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(here, "..", "..");
const tmp = mkdtempSync(path.join(tmpdir(), "draftyak-m10-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const exe = process.platform === "win32" ? ".exe" : "";
const lock = path.join(tmp, "bench.lock");
const cache = path.join(tmp, "cache");
const steps = await loadSteps(path.join(here, "steps"));

function write(file: string, text = ""): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}

let roots = 0;
function fakeRoot(): string {
	const root = path.join(tmp, `root-${++roots}`);
	write(path.join(root, ".node-version"), process.versions.node);
	write(path.join(root, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\n');
	write(path.join(root, "tools/fetch-node/versions.json"), '{ "bundled": "26.12.0" }');
	return root;
}

function context(root: string, over: Partial<StepContext> = {}): StepContext {
	const fail = async (): Promise<number> => 1;
	return {
		root,
		profile: "m10",
		env: {},
		run: fail,
		capture: async () => ({ code: 1, stdout: "", stderr: "" }),
		node: fail,
		pnpm: fail,
		turbo: fail,
		biome: fail,
		...over,
	};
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

describe("verify:m10", () => {
	it("checks prerequisites, waits for the bench lock, then the default steps, the M10 suites and adr", () => {
		const known = ["bench-lock", "lint", "typecheck", "test", "rust", "build", "m10", "adr"];
		const names = m10Profile()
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
			"m10",
			"adr",
		]);
		expect(names.filter((name) => ["build", "reserved", "m10"].includes(name))).toEqual([
			"build",
			"reserved",
			"m10",
		]);
		expect(stepsFor("default", steps).map((step) => step.name)).not.toContain("m10");
		const manifest = readFileSync(path.join(repo, "package.json"), "utf8");
		const { scripts } = JSON.parse(manifest) as { scripts: Record<string, string> };
		expect(scripts["verify:m10"]).toBe("node tools/verify/verify.ts --profile m10");
	});

	it("gives the reserved step no heavy selection, as no M10 suite is reserved, and is incomplete without its run", async () => {
		const heavyFilters = m10Profile().heavyFilters?.(repo);
		expect(heavyFilters).toEqual([]);
		const files = cells.flatMap((cell) =>
			cell.kind === "by hand" ? [] : [path.join(repo, cell.folder, cell.file)],
		);
		expect(files.filter((file) => reservedPath(file))).toEqual([]);
		const reserved = steps.find((step) => step.name === "reserved");
		const ctx = context(fakeRoot(), { heavyFilters });
		expect(await reserved?.run(ctx)).toMatchObject({ status: "incomplete" });
	});

	it("skips every later step when a tool or the bundled Node is missing", async () => {
		const plan = m10Profile({ path: lock, timeoutMs: 1_000 }).select(steps);
		const stderr = "fetch-node: --offline: SHASUMS256.txt is not cached in C:/cache\n";
		const ctx = context(fakeRoot(), { capture: async () => ({ code: 1, stdout: "", stderr }) });
		const { result, output } = await quietly(() => runAll(plan, ctx));
		expect(result[0]).toEqual({ status: "failed", reason: "missing cargo, uv, bundled node" });
		const skipped = { status: "skipped", reason: "prerequisites missing" };
		expect(result.slice(1)).toEqual(result.slice(1).map(() => skipped));
		expect(result.length).toBeGreaterThan(5);
		expect(output).toContain("verify:m10: prerequisites\n");
		expect(output).toMatch(/missing +bundled node +fetch-node: .+ C:\/cache; pnpm fetch-node down/);
		expect(output).not.toContain("verify:m1:");
		expect(existsSync(lock)).toBe(false);
	});

	it.each<[string, string]>([
		["a damaged cache", "SHASUMS256.txt for v26.12.0: signature check failed: gpgv exited 2"],
		["a relative DRAFTYAK_CACHE_DIR", "DRAFTYAK_CACHE_DIR must be absolute: rel/cache"],
	])("doesn't suggest a download, which can't fix %s", async (_what, error) => {
		const plan = m10Profile({ path: lock }).select(steps).slice(0, 1);
		const stderr = `fetch-node: ${error}\n`;
		const ctx = context(fakeRoot(), { capture: async () => ({ code: 2, stdout: "", stderr }) });
		const { output } = await quietly(() => runAll(plan, ctx));
		expect(output).toContain(`missing  bundled node  fetch-node: ${error}\n`);
	});

	it("waits for the bench lock under its own name, and skips the rest while it is held", async () => {
		const bin = path.join(tmp, "bin");
		for (const tool of ["cargo", "uvx"]) write(path.join(bin, `${tool}${exe}`));
		const answers: Record<string, string> = { cargo: "cargo 1.95.0", uvx: "uvx 0.13.1" };
		const ctx = context(fakeRoot(), {
			env: { PATH: bin },
			capture: async (command) => {
				const stdout = answers[path.parse(command).name] ?? "C:/cache/node.exe";
				return { code: 0, stdout, stderr: "" };
			},
		});
		const held = await acquireBenchLock({ path: lock, label: "s01 benchmark", idle: false });
		try {
			const plan = m10Profile({ path: lock, timeoutMs: 300, pollMs: 50 }).select(steps);
			const { result, output } = await quietly(() => runAll(plan, ctx));
			expect(result.slice(0, 2).map((outcome) => outcome.status)).toEqual(["passed", "failed"]);
			const skipped = { status: "skipped", reason: "the bench lock is held" };
			expect(result.slice(2)).toEqual(result.slice(2).map(() => skipped));
			expect(output).toContain("verify:m10: waiting up to 0.3 s for s01 benchmark (pid ");
		} finally {
			held.release();
		}
	});
});

describe("the M10 table", () => {
	const suites = cells.filter((cell): cell is Suite => cell.kind !== "by hand");

	const named = (kind: Suite["kind"]): readonly string[] =>
		suites
			.filter((suite) => suite.kind === kind)
			.map(({ row, folder, file }) => `${row} ${folder}/${file}`);

	it("keeps a cell for each heavy suite of the pilot's backlog items", () => {
		expect(named("heavy")).toEqual(
			expect.arrayContaining([
				"M10.2 apps/cli/test/build-provenance.heavy.test.ts",
				"M10.2 apps/cli/test/payload-adversarial.heavy.test.ts",
				"M10.2 apps/cli/test/payload-build.heavy.test.ts",
				"M10.2 apps/cli/test/runtime-loaders.heavy.test.ts",
				"M10.2 apps/cli/test/runtime-parent-loader.heavy.test.ts",
				"M10.4 tools/bundle-hub/test/cli-payload.heavy.test.ts",
				"M10.4 tools/bundle-hub/test/native-load.heavy.test.ts",
				"M10.5 tools/installers/test/upgrade.heavy.test.ts",
				"M10.7 apps/cli/test/recovery/restore.heavy.test.ts",
				"M10.8 tools/release-guard/test/node-signature.heavy.test.ts",
				"M10.8 tools/release-guard/test/release-dry-run.heavy.test.ts",
				"M10.8 tools/release-guard/test/schedule.heavy.test.ts",
				"M10.8 tools/release-guard/test/trusted-node.heavy.test.ts",
				"M10.10 tools/packaging/test/installed-cli-argv.heavy.test.ts",
				"M10.10 tools/packaging/test/npm.heavy.test.ts",
				"M10.11 tools/doctor/test/compiled-consumer.heavy.test.ts",
				"M10.14 tools/release-guard/test/desktop.heavy.test.ts",
			]),
		);
	});

	it("keeps a cell for each unit suite those items name", () => {
		expect(named("unit")).toEqual(
			expect.arrayContaining([
				"M10.2 apps/cli/test/commands/outbox.test.ts",
				"M10.2 apps/cli/test/doctor/offline.test.ts",
				"M10.4 tools/bundle-hub/test/pilot-bundle.test.ts",
				"M10.4 tools/bundle-hub/test/signing.test.ts",
				"M10.5 tools/installers/test/build.test.ts",
				"M10.5 tools/installers/test/hooks.test.ts",
				"M10.5 tools/installers/test/local-network.test.ts",
				"M10.5 tools/installers/test/overlay.test.ts",
				"M10.5 tools/installers/test/stage.test.ts",
				"M10.5 tools/installers/test/translocation.test.ts",
				"M10.7 apps/cli/test/recovery/restore.test.ts",
				"M10.7 apps/hub/test/recovery/backup-install.test.ts",
				"M10.7 apps/web/test/recovery/backup.test.ts",
				"M10.7 apps/web/test/recovery/restore.test.ts",
				"M10.8 tools/ci-checks/src/release-workflow.test.ts",
				"M10.8 tools/ci-checks/src/workflow-policy.1.test.ts",
				"M10.8 tools/ci-checks/src/workflow-policy.2.test.ts",
				"M10.8 tools/ci-checks/src/workflow-policy.3.test.ts",
				"M10.8 tools/release-guard/test/desktop-scope.test.ts",
				"M10.8 tools/release-guard/test/pilot-surfaces.test.ts",
				"M10.10 tools/packaging/test/launcher-callers.test.ts",
				"M10.10 tools/packaging/test/launcher-key.test.ts",
				"M10.10 tools/packaging/test/launcher-renderer.test.ts",
				"M10.10 tools/packaging/test/launcher.test.ts",
				"M10.12 tools/verify/test/m10.test.ts",
				"M10.14 apps/hub/test/authz/dev-key-class.test.ts",
				"M10.14 tools/release-guard/test/desktop.test.ts",
			]),
		);
	});

	const landed = ({ folder, file }: Suite): boolean => existsSync(path.join(repo, folder, file));

	it("names files that exist, except for pending suites", () => {
		const missing = suites.filter((suite) => suite.state === "run" && !landed(suite));
		expect(missing.map(({ id }) => id)).toEqual([]);
	});

	it("runs each suite whose file exists, instead of calling it pending", () => {
		const stale = suites.filter((suite) => suite.state !== "run" && landed(suite));
		expect(stale.map(({ id }) => id)).toEqual([]);
	});

	it("names every heavy suite in the gate's packages", () => {
		expect(tableProblems(repo, cells)).toEqual([]);
	});

	it("has unique ids, can't be changed at run time, and keeps each system's checks by hand", () => {
		expect(new Set(cells.map(({ id }) => id)).size).toBe(cells.length);
		expect(Object.isFrozen(cells)).toBe(true);
		const byHand = cells.filter(({ state }) => state === "real machine");
		expect(byHand.map(({ row, id }) => `${row} ${id}`)).toEqual(
			expect.arrayContaining([
				"M10.5 windows-install",
				"M10.5 macos-install",
				"M10.5 ubuntu-install",
				"M10.7 windows-restore",
				"M10.7 macos-restore",
				"M10.7 ubuntu-restore",
				"M10.7 cross-system-restore",
			]),
		);
	});
});

describe("the m10 step", () => {
	interface Answer {
		readonly code?: number;
		readonly statuses?: readonly string[];
		// The files the report covers; null leaves no report.
		readonly files?: readonly string[] | null;
	}

	const suite = (id: string, over: Partial<Suite> = {}): Suite => ({
		id,
		row: "M10.2",
		kind: "heavy",
		folder: "apps/cli",
		file: `test/${id}.heavy.test.ts`,
		state: "run",
		...over,
	});
	const unitSuite = (id: string, over: Partial<Suite> = {}): Suite =>
		suite(id, { kind: "unit", file: `test/${id}.test.ts`, ...over });
	const reportFile = ".cache/verify-m10.json";

	// The fields the gate reads of the report Vitest writes.
	const report = (root: string, files: readonly string[], statuses: readonly string[]): string =>
		JSON.stringify({
			testResults: files.map((file) => ({
				name: path.join(root, file).replaceAll("\\", "/"),
				assertionResults: statuses.map((status, index) => ({
					status,
					fullName: `case ${index + 1}`,
				})),
			})),
		});

	// A tree with the table's suites, and a Turbo that writes the report the answer for a suite's id
	// describes: without one, a single passing test.
	function workspace(table: readonly Cell[], answers: Readonly<Record<string, Answer>> = {}) {
		const root = fakeRoot();
		for (const cell of table) {
			if (cell.kind === "by hand" || cell.state !== "run") continue;
			const scripts = { "test:heavy": "vitest run --mode heavy" };
			write(path.join(root, cell.folder, "package.json"), JSON.stringify({ scripts }));
			write(path.join(root, cell.folder, cell.file));
		}
		const calls: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
		const running = { now: 0, most: 0 };
		const turbo = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			calls.push({ args, env: options?.env });
			running.now += 1;
			running.most = Math.max(running.most, running.now);
			await new Promise((resolve) => setTimeout(resolve, 5));
			running.now -= 1;
			const value = (flag: string): string =>
				args.find((arg) => arg.startsWith(flag))?.slice(flag.length) ?? "";
			const folder = value("--filter=./");
			const file = `${folder}/${args[args.indexOf("--") + 1]}`;
			const answer: Answer = answers[path.basename(file, ".heavy.test.ts")] ?? {};
			const { code = 0, statuses = ["passed"], files = [file] } = answer;
			if (files !== null) {
				write(path.join(root, folder, value("--outputFile=")), report(root, files, statuses));
			}
			return code;
		};
		const ctx = context(root, { turbo, env: { DRAFTYAK_CACHE_DIR: cache } });
		return { root, ctx, calls, running };
	}

	const runGate = (table: readonly Cell[], ctx: StepContext) =>
		quietly(() => gateStep(table).run(ctx));

	// The printed line of a cell: its status, row, id and detail.
	const printed = (output: string, id: string): readonly string[] =>
		output
			.split("\n")
			.map((line) => line.trim().split(/ {2,}/))
			.find((columns) => columns[2] === id) ?? [];

	it("runs one suite at a time with strict skips, and passes when every test of each passed", async () => {
		const table = [suite("one"), suite("two")];
		const { root, ctx, calls, running } = workspace(table, {
			two: { statuses: ["passed", "passed"] },
		});
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "passed" });
		expect(running.most).toBe(1);
		const env = {
			DRAFTYAK_STRICT_SKIPS: "1",
			DRAFTYAK_CACHE_DIR: cache,
			DRAFTYAK_TEST_NODE_CACHE: path.join(cache, "node", "26.12.0"),
			[RESERVED_TESTS]: undefined,
		};
		const tail = ["--reporter=default", "--reporter=json", `--outputFile=${reportFile}`];
		expect(calls).toStrictEqual(
			["test/one.heavy.test.ts", "test/two.heavy.test.ts"].map((file) => ({
				args: ["run", "test:heavy", "--filter=./apps/cli", "--concurrency=1", "--", file, ...tail],
				env,
			})),
		);
		expect(printed(output, "one")).toEqual([
			"passed",
			"M10.2",
			"one",
			"apps/cli/test/one.heavy.test.ts: 1 test",
		]);
		expect(printed(output, "two")[3]).toBe("apps/cli/test/two.heavy.test.ts: 2 tests");
		expect(output).toContain("verify:m10: 2 passed, 0 failed, 0 pending, 0 open");
		expect(existsSync(path.join(root, "apps/cli", reportFile))).toBe(false);
	});

	it.each<[string, Answer, string]>([
		["a skipped test", { statuses: ["passed", "skipped"] }, "1 of 2 tests failed or were skipped"],
		["a test to do", { statuses: ["todo", "passed"] }, "1 of 2 tests failed or were skipped"],
		["a failed test", { code: 1, statuses: ["failed"] }, "1 of 1 tests failed or were skipped"],
		["an error outside the tests", { code: 1 }, "exit code 1"],
		["no tests", { statuses: [] }, "no tests"],
		["no report", { files: null }, "no test report (exit code 0)"],
		["a run without a file", { files: [] }, "the run covered no file"],
		["a run of another file", { files: ["apps/cli/test/a.heavy.test.ts"] }, "the run covered "],
		[
			"a run of a second file",
			{ files: ["apps/cli/test/one.heavy.test.ts", "apps/cli/test/a.heavy.test.ts"] },
			"the run covered ",
		],
	])(
		"fails a suite on %s, whatever its exit code, and still runs the next",
		async (_what, answer, detail) => {
			const table = [suite("one"), suite("two")];
			const { ctx } = workspace(table, { one: answer });
			const { result, output } = await runGate(table, ctx);
			expect(result).toEqual({ status: "failed", reason: "failed: one" });
			expect(printed(output, "one")[0]).toBe("failed");
			expect(printed(output, "one")[3]).toContain(`apps/cli/test/one.heavy.test.ts: ${detail}`);
			expect(printed(output, "two")[0]).toBe("passed");
		},
	);

	it("doesn't take the report of an earlier run for this one", async () => {
		const table = [suite("one")];
		const { root, ctx } = workspace(table, { one: { files: null } });
		const stale = report(root, ["apps/cli/test/one.heavy.test.ts"], ["passed"]);
		write(path.join(root, "apps/cli", reportFile), stale);
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "failed", reason: "failed: one" });
		expect(printed(output, "one")[3]).toContain("no test report");
	});

	it("fails when a suite's file or its package's test:heavy script is removed", async () => {
		const table = [suite("one"), suite("two", { folder: "tools/bundle-hub" })];
		const { root, ctx, calls } = workspace(table);
		rmSync(path.join(root, "apps/cli/test/one.heavy.test.ts"));
		write(path.join(root, "tools/bundle-hub/package.json"), '{ "scripts": {} }');
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "failed", reason: "failed: one, two" });
		expect(printed(output, "one")[3]).toContain("the file doesn't exist");
		expect(printed(output, "two")[3]).toContain("tools/bundle-hub has no test:heavy script");
		expect(calls).toEqual([]);
	});

	it("fails a suite whose tool can't start, and still prints every cell", async () => {
		const table = [suite("one"), suite("two")];
		const { ctx } = workspace(table);
		const turbo = () => Promise.reject(new Error("turbo not found; run pnpm install"));
		const { result, output } = await runGate(table, { ...ctx, turbo });
		expect(result).toEqual({ status: "failed", reason: "failed: one, two" });
		expect(printed(output, "one")[3]).toContain("turbo not found; run pnpm install");
		expect(printed(output, "two")[3]).toContain("turbo not found; run pnpm install");
	});

	it("fails while a suite is pending, names the item it waits for, and runs the others", async () => {
		const upgrade = suite("upgrade", { row: "M10.5", state: { pending: "M10.5" } });
		const table = [suite("one"), upgrade];
		const { root, ctx, calls } = workspace(table);
		const waiting = await runGate(table, ctx);
		const pending = { status: "failed", reason: "pending: upgrade (M10.5)" };
		expect(waiting.result).toEqual(pending);
		expect(printed(waiting.output, "upgrade")).toEqual([
			"pending",
			"M10.5",
			"upgrade",
			"apps/cli/test/upgrade.heavy.test.ts: waits for M10.5",
		]);
		expect(printed(waiting.output, "one")[0]).toBe("passed");
		expect(calls).toHaveLength(1);

		write(path.join(root, "apps/cli/test/upgrade.heavy.test.ts"));
		const landed = await runGate(table, ctx);
		expect(landed.result).toEqual(pending);
		expect(printed(landed.output, "upgrade")[3]).toContain("the file is there now: set it to run");
	});

	it("fails on two cells with one id, and on a heavy suite that no cell runs", async () => {
		const table = [suite("one"), suite("one", { file: "test/two.heavy.test.ts" })];
		const { root, ctx } = workspace(table);
		const tools = ["bundle-hub", "doctor", "installers", "packaging", "release-guard"];
		const unnamed = ["apps/cli", ...tools.map((name) => `tools/${name}`)].map(
			(folder) => `${folder}/test/new.heavy.test.ts`,
		);
		for (const file of unnamed) write(path.join(root, file));
		write(path.join(root, "tools/doctor/node_modules/dep/test/theirs.heavy.test.ts"));
		const reasons = unnamed.map((file) => `no cell runs ${file}`);
		expect((await runGate(table, ctx)).result).toEqual({
			status: "failed",
			reason: ["two cells are called one", ...reasons].join("; "),
		});
	});

	it("lists checks for a real machine as open, never as passed, and doesn't fail on them", async () => {
		const byHand = cells.filter(({ state }) => state === "real machine");
		const table = [suite("one"), ...byHand];
		const { ctx } = workspace(table);
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "passed" });
		expect(byHand.map(({ id }) => printed(output, id)[0])).toEqual(
			byHand.map(() => "real machine"),
		);
		expect(output).toContain(
			`verify:m10: 1 passed, 0 failed, 0 pending, ${byHand.length} open for a person on a real machine`,
		);
	});

	it("passes a unit suite whose file exists without starting anything", async () => {
		const table = [unitSuite("outbox")];
		const { ctx, calls } = workspace(table);
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "passed" });
		expect(printed(output, "outbox")).toEqual([
			"passed",
			"M10.2",
			"outbox",
			"apps/cli/test/outbox.test.ts: runs in the test step",
		]);
		expect(calls).toEqual([]);
	});

	it("fails when a unit suite's file is missing", async () => {
		const table = [suite("one"), unitSuite("outbox")];
		const { root, ctx } = workspace(table);
		rmSync(path.join(root, "apps/cli/test/outbox.test.ts"));
		const { result, output } = await runGate(table, ctx);
		expect(result).toEqual({ status: "failed", reason: "failed: outbox" });
		expect(printed(output, "outbox")[0]).toBe("failed");
		expect(printed(output, "outbox")[3]).toBe(
			"apps/cli/test/outbox.test.ts: the file doesn't exist",
		);
	});

	it("fails while a unit suite is pending, also once its file has landed", async () => {
		const table = [unitSuite("signing", { row: "M10.4", state: { pending: "M10.4" } })];
		const { root, ctx } = workspace(table);
		const file = "apps/cli/test/signing.test.ts";
		const pending = { status: "failed", reason: "pending: signing (M10.4)" };
		const waiting = await runGate(table, ctx);
		expect(waiting.result).toEqual(pending);
		expect(printed(waiting.output, "signing")).toEqual([
			"pending",
			"M10.4",
			"signing",
			`${file}: waits for M10.4`,
		]);
		write(path.join(root, file));
		const landed = await runGate(table, ctx);
		expect(landed.result).toEqual(pending);
		expect(printed(landed.output, "signing")[3]).toContain("the file is there now: set it to run");
	});

	it.each(["one.heavy.test.ts", "one.live.test.ts", "one.device.test.ts", "one.ts"])(
		"refuses %s as a unit suite, since the unit tier doesn't run it",
		async (name) => {
			const table = [unitSuite("one", { folder: "tools/verify", file: `test/${name}` })];
			const { result, output } = await runGate(table, workspace(table).ctx);
			expect(result).toEqual({ status: "failed", reason: "failed: one" });
			expect(printed(output, "one")[3]).toBe(
				`tools/verify/test/${name}: the unit tier doesn't run it`,
			);
		},
	);

	it("names the postponed items, which have no cell", async () => {
		const postponed = ["M10.3", "M10.6", "M10.9", "M10.13a", "M10.13b", "M10.13c"];
		expect(cells.filter(({ row }) => postponed.includes(row))).toEqual([]);
		const table = [suite("one")];
		const { output } = await runGate(table, workspace(table).ctx);
		expect(output).toContain(
			`verify:m10: postponed, not part of this gate: ${postponed.join(", ")}`,
		);
	});

	it("reads real Vitest reports from a package that ignores DRAFTYAK_STRICT_SKIPS", async () => {
		const table = [
			suite("passes"),
			suite("skips"),
			suite("later"),
			suite("light", { file: "test/light.test.ts" }),
		];
		const { root, ctx } = workspace(table);
		const folder = path.join(root, "apps/cli");
		const runs = 'it("runs", () => {});\n';
		write(path.join(folder, "test/passes.heavy.test.ts"), runs);
		write(path.join(folder, "test/skips.heavy.test.ts"), `${runs}it.skip("waits", () => {});\n`);
		write(path.join(folder, "test/later.heavy.test.ts"), `${runs}it.todo("comes later");\n`);
		write(path.join(folder, "test/light.test.ts"), runs);
		const shared = pathToFileURL(path.join(repo, "vitest.shared.ts")).href;
		write(
			path.join(folder, "vitest.config.mjs"),
			`import { vitestConfig } from ${JSON.stringify(shared)};
export default (env) => {
	const config = vitestConfig(env);
	return { ...config, test: { ...config.test, globals: true } };
};
`,
		);

		const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
		const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: { vitest: string } };
		const script = [path.join(path.dirname(manifest), bin.vitest), "run", "--mode", "heavy"];
		// A clean child: no outer Vitest state, colours or CI behaviour.
		const inherited = /^(?:VITEST|TEST$|NODE_ENV$|FORCE_COLOR$|GITHUB_ACTIONS$|CI$)/i;
		const clean = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !inherited.test(name)),
		);
		// What Turbo and the package's script do with the arguments after `--`.
		const turbo = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			const passed = args.slice(args.indexOf("--") + 1);
			const command = {
				command: process.execPath,
				args: [...script, "--configLoader", "native", ...passed],
			};
			return (await capture(command, { cwd: folder, env: { ...clean, ...options?.env } })).code;
		};
		const { result, output } = await runGate(table, { ...ctx, turbo });
		expect(result).toEqual({ status: "failed", reason: "failed: skips, later, light" });
		expect(["passes", "skips", "later", "light"].map((id) => printed(output, id)[3])).toEqual([
			"apps/cli/test/passes.heavy.test.ts: 1 test",
			"apps/cli/test/skips.heavy.test.ts: 1 of 2 tests failed or were skipped",
			"apps/cli/test/later.heavy.test.ts: 1 of 2 tests failed or were skipped",
			"apps/cli/test/light.test.ts: the run covered no file",
		]);
		expect(output).toMatch(/^verify:m10: skipped: .*waits$/m);
	}, 120_000);
});
