import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type Clause, clauses } from "../lib/m5-clauses.ts";
import {
	loadSteps,
	type Step,
	type StepContext,
	type StepOutcome,
	stepsFor,
} from "../lib/registry.ts";
import { capture, type RunOptions } from "../lib/spawn.ts";
import type { Suite } from "../lib/suite-report.ts";
import { m5Profile } from "../profiles/m5.ts";
import { gateStep, mapProblems, roadmapClauses, suites, suitesLeftOut } from "../steps/m5.ts";

const here = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(here, "..", "..");
const tmp = mkdtempSync(path.join(tmpdir(), "draftyak-m5-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const steps = await loadSteps(path.join(here, "steps"));
const roadmap = "docs/roadmap/m5.md";

function write(file: string, text = ""): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}

let roots = 0;
const newRoot = (): string => path.join(tmp, `root-${++roots}`);

function context(root: string, over: Partial<StepContext> = {}): StepContext {
	const fail = async (): Promise<number> => 1;
	return {
		root,
		profile: "m5",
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

describe("verify:m5", () => {
	it("checks prerequisites, waits for the bench lock, then the default steps, the M5 suites and adr", () => {
		const known = ["bench-lock", "lint", "typecheck", "test", "rust", "build", "m5", "adr"];
		const names = m5Profile()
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
			"m5",
			"adr",
		]);
		expect(stepsFor("default", steps).map((step) => step.name)).not.toContain("m5");
		const manifest = readFileSync(path.join(repo, "package.json"), "utf8");
		const { scripts } = JSON.parse(manifest) as { scripts: Record<string, string> };
		expect(scripts["verify:m5"]).toBe("node tools/verify/verify.ts --profile m5");
	});

	it("tells the reserved step that it runs in a gate, with no filters of its own", () => {
		expect(m5Profile().heavyFilters?.(repo)).toEqual([]);
	});

	it("skips every later step when a tool is missing", async () => {
		const root = newRoot();
		write(path.join(root, ".node-version"), process.versions.node);
		write(path.join(root, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\n');
		const lock = path.join(tmp, "bench.lock");
		const plan = m5Profile({ path: lock, timeoutMs: 1_000 }).select(steps);
		const { result, output } = await quietly(() => runAll(plan, context(root)));
		expect(result[0]).toEqual({ status: "failed", reason: "missing cargo, uv" });
		const skipped = { status: "skipped", reason: "prerequisites missing" };
		expect(result.slice(1)).toEqual(result.slice(1).map(() => skipped));
		expect(output).toContain("verify:m5: prerequisites\n");
		expect(existsSync(lock)).toBe(false);
	});
});

describe("the map of M5's clauses", () => {
	const markdown = readFileSync(path.join(repo, roadmap), "utf8");
	const proofs = clauses.flatMap((clause) => ("tests" in clause ? clause.tests : []));

	it("is compared with all three tables of clauses in the roadmap", () => {
		const numbered = (letter: string, count: number): string[] =>
			Array.from({ length: count }, (_, index) => `${letter}${`${index + 1}`.padStart(2, "0")}`);
		const ids = roadmapClauses(markdown).map(({ id }) => id);
		expect(ids).toEqual(expect.arrayContaining([...numbered("D", 39), ...numbered("A", 11)]));
		expect(ids).toEqual(
			expect.arrayContaining([
				"Unit and boundary inputs",
				"Footer immutability after approval",
				"Injected mail steers drafting",
				"Test hooks and CI supply chain",
			]),
		);
	});

	it("has each clause once, and postpones only what the roadmap postpones", () => {
		expect([...mapProblems(markdown, clauses)]).toEqual([]);
		const postponed = clauses.filter(({ state }) => state === "postponed");
		expect(postponed.map(({ id }) => id)).toEqual([
			"D10",
			"Agent proposes an exfiltrating send",
			"Agent leaks or mutates mail",
			"Injected mail steers lookups",
			"Tool upstream receives or trains on inbox data",
			"Shared OAuth AS, MCP prompts/resources/Apps/completion and SMS-specific threats",
		]);
	});

	it("names the tests of each clause that waits for a person, unless no test can show it", () => {
		const untested = clauses.filter(
			(clause) => clause.state === "pending" && clause.tests.length === 0,
		);
		expect(untested.map(({ id }) => id)).toEqual(["Test hooks and CI supply chain"]);
	});

	// The gate itself looks for the titles in its run; this finds a renamed one without a run. Vitest
	// reports a test that is expected to fail as passed, so none of the proofs may be one.
	it("names titles that its test files still have, in files that a suite runs", () => {
		const read = (file: string): string => readFileSync(path.join(repo, file), "utf8");
		const source = (file: string): string => {
			const text = read(file);
			const cases = [...text.matchAll(/from "\.\/([^"]+\.cases\.ts)"/g)];
			return [text, ...cases.map(([, name]) => read(`${path.posix.dirname(file)}/${name}`))].join();
		};
		const proves = ({ file, title }: (typeof proofs)[number]): boolean => {
			const before = source(file).split(JSON.stringify(title)).slice(0, -1);
			return before.length > 0 && !before.some((text) => /\.fails\(\s*$/.test(text));
		};
		expect(proofs.filter((proof) => !proves(proof))).toEqual([]);
		const covers = (suite: Suite, file: string): boolean =>
			suite.file === undefined
				? file.startsWith(`${suite.folder}/`) && !file.endsWith(".heavy.test.ts")
				: file === `${suite.folder}/${suite.file}`;
		expect(proofs.filter(({ file }) => !suites.some((suite) => covers(suite, file)))).toEqual([]);
	});

	it("names a backlog item of its own row for each clause without a test", () => {
		// A row can name a range, such as M5.14–M5.16.
		const range = (_: string, from: string, to: string): string =>
			Array.from(
				{ length: Number(to) - Number(from) + 1 },
				(_, at) => `M5.${Number(from) + at}`,
			).join();
		const itemsIn = (text = ""): readonly string[] =>
			text.replace(/M5\.(\d+)–M5\.(\d+)/g, range).match(/M5\.\d+[ab]?/g) ?? [];
		const covering = new Map(roadmapClauses(markdown).map((row) => [row.id, row.covering]));
		const unknown = clauses.filter((clause) => {
			if (clause.state !== "missing") return false;
			const items = itemsIn(clause.item);
			const row = itemsIn(covering.get(clause.id));
			return (
				items.length === 0 ||
				items.some((item) => !row.includes(item) || !markdown.includes(`\n### ${item} `))
			);
		});
		expect(unknown.map(({ id }) => id)).toEqual([]);
	});

	it("comes with a suite for each heavy and browser suite of Gmail", () => {
		expect(suitesLeftOut(repo, suites)).toEqual([]);
		const files = suites.map(({ folder, file = "package.json" }) => `${folder}/${file}`);
		expect(files.filter((file) => !existsSync(path.join(repo, file)))).toEqual([]);
	});
});

describe("the m5 step", () => {
	interface Case {
		readonly title: string;
		readonly groups?: readonly string[];
		readonly status?: string;
		readonly tags?: readonly string[];
	}

	interface Answer {
		readonly code?: number;
		// The report's tests by file; null leaves no report.
		readonly files?: Readonly<Record<string, readonly Case[]>> | null;
	}

	interface Setting {
		readonly map?: readonly Clause[];
		readonly answers?: Readonly<Record<string, Answer>>;
		readonly markdown?: string;
		// Files that aren't on disk, though the report may name them.
		readonly gone?: readonly string[];
	}

	const dates = "packages/fakes/test/dates.test.ts";
	const timers = "apps/hub/test/timers.heavy.test.ts";
	const table: readonly Suite[] = [
		{ id: "F", folder: "packages/fakes" },
		{ id: "timers", folder: "apps/hub", file: "test/timers.heavy.test.ts" },
	];

	const date: Clause = {
		id: "D01",
		state: "proven",
		tests: [{ file: dates, title: "keeps the date" }],
	};
	const clock: Clause = {
		id: "D02",
		state: "proven",
		tests: [
			{ file: dates, title: "starts late" },
			{ file: timers, title: "waits" },
		],
	};
	const tunnel: Clause = { id: "D10", state: "postponed", until: "the headless distribution" };
	const sleep: Clause = {
		id: "Real sleep of a laptop",
		state: "pending",
		tests: [],
		byHand: "close the lid",
	};
	const small: readonly Clause[] = [date, clock, tunnel, sleep];

	const markdown = `# M5 backlog: Gmail

| Command ID | Acceptance command |
| --- | --- |
| F | \`pnpm --filter @draftyak/fakes test\` |

| Clause | Covering items | Required case |
| --- | --- | --- |
| D01: the date | M5.19a | F |
| D02: the clock | M5.16 | F, V |
| D10: an SSH tunnel | M5.18; postponed with headless distribution | Postponed |

| Required suite clause | Covering items | Required case |
| :-- | :-: | --: |
| Real sleep of a laptop | M5.16 | V |
`;

	const kept: Case = { title: "keeps the date" };
	const started: Case = { title: "starts late", groups: ["the clock"] };
	const passing: Readonly<Record<string, Answer>> = {
		F: { files: { [dates]: [kept, started] } },
		timers: { files: { [timers]: [{ title: "waits" }] } },
	};

	const report = (root: string, files: Readonly<Record<string, readonly Case[]>>): string =>
		JSON.stringify({
			testResults: Object.entries(files).map(([file, cases]) => ({
				name: path.join(root, file).replaceAll("\\", "/"),
				assertionResults: cases.map(({ title, groups = [], status = "passed", tags = [] }) => ({
					ancestorTitles: groups,
					title,
					fullName: [...groups, title].join(" "),
					status,
					tags,
				})),
			})),
		});

	// A tree with the two suites, and a Turbo that writes the report of the suite it is asked for.
	function workspace(setting: Setting = {}) {
		const root = newRoot();
		const scripts = { test: "vitest run", "test:heavy": "vitest run --mode heavy" };
		for (const { folder } of table) {
			write(path.join(root, folder, "package.json"), JSON.stringify({ scripts }));
		}
		for (const file of [dates, timers]) {
			if (!setting.gone?.includes(file)) write(path.join(root, file));
		}
		write(path.join(root, roadmap), setting.markdown ?? markdown);
		const calls: { args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
		const turbo = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			calls.push({ args, env: options?.env });
			const suite = args[1] === "test" ? "F" : "timers";
			const { code = 0, files = {} } = { ...passing, ...setting.answers }[suite] ?? {};
			const folder = args[2]?.replace("--filter=./", "") ?? "";
			const output = args.at(-1)?.replace("--outputFile=", "") ?? "";
			if (files !== null) write(path.join(root, folder, output), report(root, files));
			return code;
		};
		return { root, ctx: context(root, { turbo }), calls };
	}

	const runGate = (map: readonly Clause[], ctx: StepContext) =>
		quietly(() => gateStep(map, table).run(ctx));

	// The status and the text that the gate prints for a clause or a suite.
	function printed(output: string, id: string): readonly string[] {
		const lines = output.split("\n").flatMap((line) => {
			const [, status = "", text = ""] = /^ {2}(\w+) +(.+)$/.exec(line) ?? [];
			return text.startsWith(`${id}: `) ? [[status, text.slice(id.length + 2)]] : [];
		});
		expect(lines).toHaveLength(1);
		return lines[0] ?? [];
	}

	it("passes when the run has every title that the map names, and lists the open clauses", async () => {
		const { root, ctx, calls } = workspace();
		const { result, output } = await runGate(small, ctx);
		expect(result).toEqual({ status: "passed" });
		const flags = ["--only", "--force", "--"];
		const tail = ["--reporter=default", "--reporter=json", "--outputFile=.cache/verify-m5.json"];
		const env = { DRAFTYAK_STRICT_SKIPS: "1" };
		expect(calls).toEqual([
			{ args: ["run", "test", "--filter=./packages/fakes", ...flags, ...tail], env },
			{
				args: [
					"run",
					"test:heavy",
					"--filter=./apps/hub",
					...flags,
					"test/timers.heavy.test.ts",
					...tail,
				],
				env,
			},
		]);
		expect(existsSync(path.join(root, "packages/fakes/.cache/verify-m5.json"))).toBe(false);
		expect(printed(output, "F")).toEqual(["passed", "packages/fakes: 2 tests"]);
		expect(printed(output, "timers")).toEqual(["passed", `${timers}: 1 test`]);
		expect(printed(output, "D01")).toEqual(["proven", `${dates} "keeps the date"`]);
		expect(printed(output, "D02")).toEqual(["proven", `${dates} "starts late"; ${timers} "waits"`]);
		expect(printed(output, "D10")).toEqual(["postponed", "waits for the headless distribution"]);
		expect(printed(output, "Real sleep of a laptop")).toEqual([
			"pending",
			"by hand: close the lid",
		]);
		expect(output).toContain("verify:m5: 2 proven, 0 failed, 0 missing, 1 pending, 1 postponed");
	});

	it("checks the tests of a clause that waits for a person like any other proof", async () => {
		const run = (title: string) => {
			const waiting: Clause = { ...sleep, tests: [{ file: timers, title }] };
			return runGate([date, clock, tunnel, waiting], workspace().ctx);
		};
		const there = await run("waits");
		expect(there.result).toEqual({ status: "passed" });
		expect(printed(there.output, sleep.id)).toEqual([
			"pending",
			`${timers} "waits"; by hand: close the lid`,
		]);
		const gone = await run("wakes");
		expect(gone.result).toEqual({ status: "failed", reason: `failed: ${sleep.id}` });
		expect(printed(gone.output, sleep.id)).toEqual(["failed", `${timers} has no test "wakes"`]);
	});

	const F = (cases: readonly Case[], code = 0): Setting => ({
		answers: { F: { code, files: { [dates]: cases } } },
	});

	it.each<[string, Setting, string, string, string]>([
		[
			"a removed test title",
			F([started]),
			"failed: D01",
			"D01",
			`${dates} has no test "keeps the date"`,
		],
		[
			"a proof that is only a group's title",
			F([kept, { title: "is a function", groups: ["starts late"] }]),
			"failed: D02",
			"D02",
			`${dates} has no test "starts late"`,
		],
		[
			"a skipped proof",
			F([{ ...kept, status: "skipped" }, started]),
			"failed: F, D01",
			"D01",
			`${dates}: "keeps the date" is skipped`,
		],
		[
			"a proof that a requires: tag skipped, in a suite that passes",
			F([{ ...kept, status: "skipped", tags: ["requires:linux"] }, started]),
			"failed: D01",
			"D01",
			`${dates}: "keeps the date" is skipped`,
		],
		[
			"a failed proof",
			F([{ ...kept, status: "failed" }, started], 1),
			"failed: F, D01",
			"D01",
			`${dates}: "keeps the date" is failed`,
		],
		[
			"one of two tests with a proof's title to do",
			F([kept, started, { ...started, groups: ["the calendar"], status: "todo" }]),
			"failed: F, D02",
			"D02",
			`${dates}: "the calendar starts late" is todo`,
		],
		[
			"a skipped test that proves nothing",
			F([kept, started, { title: "is late", status: "skipped" }]),
			"failed: F",
			"F",
			"packages/fakes: 1 of 3 tests failed or were skipped",
		],
		[
			"a suite whose tests are all skipped by a requires: tag",
			{
				answers: {
					timers: {
						files: { [timers]: [{ title: "waits", status: "skipped", tags: ["requires:linux"] }] },
					},
				},
			},
			"failed: timers, D02",
			"timers",
			`${timers}: a tag skipped every test`,
		],
		[
			"an empty suite",
			{ answers: { F: { files: {} } } },
			"failed: F, D01, D02",
			"F",
			"packages/fakes: the run covered no file",
		],
		[
			"a file without tests",
			{ answers: { F: { files: { [dates]: [kept, started], "packages/fakes/a.test.ts": [] } } } },
			"failed: F",
			"F",
			"packages/fakes: no tests in packages/fakes/a.test.ts",
		],
		[
			"a suite without a report",
			{ answers: { F: { files: null } } },
			"failed: F, D01, D02",
			"D01",
			`no suite ran a test of ${dates}`,
		],
		[
			"an error outside the tests",
			F([kept, started], 1),
			"failed: F",
			"F",
			"packages/fakes: exit code 1",
		],
		[
			"a heavy run of another file",
			{ answers: { timers: { files: { "apps/hub/test/a.heavy.test.ts": [{ title: "waits" }] } } } },
			"failed: timers, D02",
			"timers",
			`${timers}: the run covered apps/hub/test/a.heavy.test.ts`,
		],
		[
			"two proofs whose file is gone",
			{
				gone: [timers],
				map: [
					date,
					{ ...clock, tests: ["waits", "wakes"].map((title) => ({ file: timers, title })) },
					tunnel,
					sleep,
				],
			},
			"failed: D02",
			"D02",
			`${timers} doesn't exist`,
		],
		[
			"a proven clause without a test",
			{ map: [{ ...date, tests: [] }, clock, tunnel, sleep] },
			"failed: D01",
			"D01",
			"the map names no test",
		],
		[
			"a clause id that the roadmap doesn't have",
			{ map: [...small, { ...date, id: "D99" }] },
			"failed: D99",
			"D99",
			`${roadmap} has no such clause`,
		],
		[
			"a clause that the map doesn't have",
			{ map: [date, clock, tunnel] },
			"failed: Real sleep of a laptop",
			"Real sleep of a laptop",
			"the map has no entry for it",
		],
		["a clause listed twice", { map: [...small, date] }, "failed: D01", "D01", "twice in the map"],
		[
			"a clause that is twice in the roadmap",
			{
				markdown: markdown.replace("D02: the clock", "D01: the clock"),
				map: [date, tunnel, sleep],
			},
			"failed: D01",
			"D01",
			`twice in ${roadmap}`,
		],
		[
			"a postponed clause marked as proven",
			{ map: [date, clock, { ...date, id: "D10" }, sleep] },
			"failed: D10",
			"D10",
			`${roadmap} postpones it, so it can't be proven`,
		],
		[
			"a clause that only the map postpones",
			{ map: [{ ...tunnel, id: "D01" }, clock, tunnel, sleep] },
			"failed: D01",
			"D01",
			`${roadmap} doesn't postpone it`,
		],
	])("fails on %s", async (_what, setting, reason, id, detail) => {
		const { result, output } = await runGate(setting.map ?? small, workspace(setting).ctx);
		expect(result).toEqual({ status: "failed", reason });
		expect(printed(output, id)).toEqual(["failed", detail]);
	});

	it("fails while clauses have no test, and names the item each one belongs to", async () => {
		const gaps: readonly Clause[] = [
			{ id: "D01", state: "missing", item: "M5.19a", gap: "the date isn't kept" },
			{ id: "D02", state: "missing", item: "M5.16", gap: "no clock", byHand: "close the lid" },
		];
		const { ctx } = workspace();
		const both = await runGate([...gaps, tunnel, sleep], ctx);
		expect(both.result).toEqual({ status: "failed", reason: "2 clauses have no test" });
		expect(printed(both.output, "D01")).toEqual([
			"missing",
			"no test (M5.19a): the date isn't kept",
		]);
		expect(printed(both.output, "D02")).toEqual([
			"missing",
			"no test (M5.16): no clock; then by hand: close the lid",
		]);
		const one = await runGate([...gaps.slice(0, 1), clock, tunnel, sleep], ctx);
		expect(one.result).toEqual({ status: "failed", reason: "1 clause has no test" });
	});

	it("fails on a heavy or browser suite of Gmail that it doesn't run", async () => {
		const { root, ctx } = workspace();
		const unnamed = [
			"apps/hub/test/channels-gmail/new.heavy.test.ts",
			"apps/web/e2e/gmail-connect.spec.ts",
			"packages/fakes/test/google-oauth.heavy.test.ts",
			"plugins/channel-gmail/test/new.heavy.test.ts",
		];
		const others = [
			"apps/hub/node_modules/gmail/test/theirs.heavy.test.ts",
			"apps/hub/test/channels-gmail/new.test.ts",
			"apps/hub/test/outbox/other.heavy.test.ts",
			"apps/web/e2e/flags.spec.ts",
		];
		for (const file of [...unnamed, ...others]) write(path.join(root, file));
		expect((await runGate(small, ctx)).result).toEqual({
			status: "failed",
			reason: unnamed.map((file) => `no suite runs ${file}`).join("; "),
		});
	});

	it("doesn't take the report of an earlier run for this one", async () => {
		const { root, ctx } = workspace({ answers: { F: { files: null } } });
		const stale = report(root, { [dates]: [kept, started] });
		write(path.join(root, "packages/fakes/.cache/verify-m5.json"), stale);
		const { result, output } = await runGate(small, ctx);
		expect(result).toEqual({ status: "failed", reason: "failed: F, D01, D02" });
		expect(printed(output, "F")[1]).toBe("packages/fakes: no test report (exit code 0)");
	});

	it("runs the other suites when one can't start", async () => {
		const { root, ctx, calls } = workspace();
		write(path.join(root, "packages/fakes/package.json"), '{ "scripts": {} }');
		const removed = await runGate(small, ctx);
		expect(removed.result).toEqual({ status: "failed", reason: "failed: F, D01, D02" });
		expect(printed(removed.output, "F")).toEqual([
			"failed",
			"packages/fakes: packages/fakes has no test script",
		]);
		expect(printed(removed.output, "timers")[0]).toBe("passed");
		expect(calls).toHaveLength(1);

		const turbo = () => Promise.reject(new Error("turbo not found; run pnpm install"));
		const { result, output } = await runGate(small, { ...workspace().ctx, turbo });
		expect(result).toEqual({ status: "failed", reason: "failed: F, timers, D01, D02" });
		expect(printed(output, "timers")[1]).toBe(`${timers}: turbo not found; run pnpm install`);
	});

	it("reads real Vitest reports of both tiers", async () => {
		const { root, ctx } = workspace();
		const tests = {
			[dates]: `describe("the clock", () => {
	it("starts late", () => {});
	it.each([1, 2])("starts at %s", () => {});
});
it("keeps the date", () => {});
it("asks the key store", { tags: ["requires:nothing"] }, () => {});
`,
			[timers]: 'it("waits", () => {});\nit.skip("sleeps", () => {});\n',
		};
		const shared = pathToFileURL(path.join(repo, "vitest.shared.ts")).href;
		const config = `import { heavyVitestConfig } from ${JSON.stringify(shared)};
export default (env) => {
	const nothing = { description: "never there", detect: () => false };
	const config = heavyVitestConfig(env, { nothing });
	return { ...config, test: { ...config.test, globals: true } };
};
`;
		for (const [file, source] of Object.entries(tests)) write(path.join(root, file), source);
		for (const { folder } of table) write(path.join(root, folder, "vitest.config.mjs"), config);

		const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
		const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: { vitest: string } };
		const script = [path.join(path.dirname(manifest), bin.vitest), "run"];
		// A clean child: no outer Vitest state, colours or CI behaviour.
		const inherited = /^(?:VITEST|TEST$|NODE_ENV$|FORCE_COLOR$|GITHUB_ACTIONS$|CI$)/i;
		const clean = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !inherited.test(name)),
		);
		// What Turbo and the package's script do with the arguments after `--`.
		const turbo = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			const mode = args[1] === "test:heavy" ? ["--mode", "heavy"] : [];
			const passed = args.slice(args.indexOf("--") + 1);
			const command = {
				command: process.execPath,
				args: [...script, ...mode, "--configLoader", "native", ...passed],
			};
			const cwd = path.join(root, args[2]?.replace("--filter=./", "") ?? "");
			return (await capture(command, { cwd, env: { ...clean, ...options?.env } })).code;
		};
		const { result, output } = await runGate(small, { ...ctx, turbo });
		expect(result).toEqual({ status: "failed", reason: "failed: timers" });
		expect(printed(output, "F")).toEqual([
			"passed",
			"packages/fakes: 4 tests, 1 skipped by a requires: tag",
		]);
		expect(printed(output, "timers")).toEqual([
			"failed",
			`${timers}: 1 of 2 tests failed or were skipped`,
		]);
		expect(output).toContain(`verify:m5: skipped: ${timers}: sleeps`);
		expect(printed(output, "D01")[0]).toBe("proven");
		expect(printed(output, "D02")[0]).toBe("proven");
	}, 120_000);
});
