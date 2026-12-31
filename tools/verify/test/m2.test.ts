import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { context as stepContext } from "../lib/context.ts";
import { type Clause, clauses, type Proof, selfSkipping } from "../lib/m2-clauses.ts";
import {
	loadSteps,
	type Step,
	type StepContext,
	type StepOutcome,
	stepsFor,
} from "../lib/registry.ts";
import type { RunOptions } from "../lib/spawn.ts";
import type { Suite } from "../lib/suite-report.ts";
import { m2Profile } from "../profiles/m2.ts";
import {
	elsewhere,
	gateStep,
	mapProblems,
	restOf,
	roadmapClauses,
	testsOf,
	unitSuites,
} from "../steps/m2.ts";

const here = path.resolve(import.meta.dirname, "..");
const repo = path.resolve(here, "..", "..");
const tmp = mkdtempSync(path.join(tmpdir(), "draftyak-m2-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const steps = await loadSteps(path.join(here, "steps"));
const roadmap = "docs/roadmap/m2.md";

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
		profile: "m2",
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

describe("verify:m2", () => {
	it("runs the steps of verify:m1, then waits for the bench lock and runs the M2 suites", () => {
		const names = m2Profile()
			.select(steps)
			.map((step) => step.name);
		const known = ["lint", "typecheck", "test", "rust", "build", "test:heavy", "m2", "adr"];
		expect(names.slice(0, 2)).toEqual(["prerequisites", "bench-lock"]);
		expect(names.filter((name) => ["bench-lock", ...known].includes(name))).toEqual([
			"bench-lock",
			"lint",
			"typecheck",
			"test",
			"bench-lock",
			"rust",
			"build",
			"bench-lock",
			"test:heavy",
			"bench-lock",
			"m2",
			"adr",
		]);
		expect(stepsFor("default", steps).map((step) => step.name)).not.toContain("m2");
		const manifest = readFileSync(path.join(repo, "package.json"), "utf8");
		const { scripts } = JSON.parse(manifest) as { scripts: Record<string, string> };
		expect(scripts["verify:m2"]).toBe("node tools/verify/verify.ts --profile m2");
	});

	it("skips every later step when a tool is missing", async () => {
		const root = newRoot();
		write(path.join(root, ".node-version"), process.versions.node);
		write(path.join(root, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\n');
		const lock = path.join(tmp, "bench.lock");
		const plan = m2Profile({ path: lock, timeoutMs: 1_000 }).select(steps);
		const { result, output } = await quietly(() => runAll(plan, context(root)));
		expect(result[0]).toEqual({ status: "failed", reason: "missing cargo, uv" });
		const skipped = { status: "skipped", reason: "prerequisites missing" };
		expect(result.slice(1)).toEqual(result.slice(1).map(() => skipped));
		expect(output).toContain("verify:m2: prerequisites\n");
		expect(existsSync(lock)).toBe(false);
	});
});

describe("the map of M2's clauses", () => {
	const markdown = readFileSync(path.join(repo, roadmap), "utf8");
	const rows = roadmapClauses(markdown);
	const named = clauses.flatMap(testsOf);
	const ids = (state: Clause["state"]): string[] =>
		clauses.filter((clause) => clause.state === state).map(({ id }) => id);

	// A test file, together with the shared cases that it registers and the list of hostile modules that
	// it makes titles from.
	const hostileModules = "packages/fake-commercial/src/index.ts";
	const sources = new Map<string, string>();
	function sourceOf(file: string): string {
		const known = sources.get(file);
		if (known !== undefined) return known;
		const own = readFileSync(path.join(repo, file), "utf8");
		const cases = [...own.matchAll(/from "\.\/([^"]+\.cases\.ts)"/g)];
		const others = cases.map(([, name]) => `${path.posix.dirname(file)}/${name}`);
		if (own.includes('from "@draftyak/fake-commercial"')) others.push(hostileModules);
		const source = [own, ...others.map(sourceOf)].join("\n");
		sources.set(file, source);
		return source;
	}
	// Its string literals, and those among them that can be a title with parameters (%s, $name or a
	// template's). If little of such a title is fixed, the file has to have the values, too.
	interface Titles {
		readonly literals: ReadonlySet<string>;
		readonly patterns: readonly { readonly pattern: RegExp; readonly vague: boolean }[];
	}
	const titles = new Map<string, Titles>();
	function titlesIn(file: string): Titles {
		const known = titles.get(file);
		if (known !== undefined) return known;
		const literals = new Set<string>();
		for (const [, quoted, template = ""] of sourceOf(file).matchAll(
			/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g,
		)) {
			literals.add(quoted === undefined ? template : quoted.replace(/\\(["'\\])/g, "$1"));
		}
		const patterns = [...literals]
			.map((text) => text.split(/%[a-z]|\$\{[^}]*\}|\$\w+(?:\.\w+)*/))
			.filter((fixed) => fixed.length > 1)
			.map((fixed) => {
				const parts = fixed.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
				return {
					pattern: new RegExp(`^${parts.join("(.+)")}$`),
					vague: fixed.join("").length < 10,
				};
			});
		const all = { literals, patterns };
		titles.set(file, all);
		return all;
	}
	function hasTitle({ file, title }: Proof): boolean {
		const { literals, patterns } = titlesIn(file);
		return (
			literals.has(title) ||
			patterns.some(({ pattern, vague }) => {
				const [, ...values] = pattern.exec(title) ?? [];
				return values.length > 0 && (!vague || values.every((value) => literals.has(value)));
			})
		);
	}

	it("is compared with all four tables of clauses in the roadmap", () => {
		expect(rows.map(({ id }) => id)).toEqual(
			expect.arrayContaining([
				"Durable jobs, leases, crash recovery, ID-only events",
				"Audit tampering detected; no SQLite header; wrong key fail closed",
				"SSRF/DNS rebinding",
				"FTS kept-test absorption",
			]),
		);
	});

	it("has each clause once, and postpones only what the roadmap postpones", () => {
		expect([...mapProblems(markdown, clauses)]).toEqual([]);
		expect(ids("postponed")).toEqual([
			"Postponed for pilot: tool host canonical discovery, per-job recheck, lookup-bound GET/HEAD, secret substitution and caps",
			"Postponed for pilot: hostile tool outside-lookup/secret-URL/write/ws egress and poisoned discovery refuse/quarantine",
			"Tool poisoning/rug pull (postponed for pilot)",
			"Tool plugin exfiltrates/beacons (postponed for pilot)",
			"Calendar address theft (postponed for pilot)",
		]);
		expect(ids("outside")).toEqual([
			"Other §9.2 rows",
			"E2E, MCP conformance, OAuth AS, Rust vectors and template smoke",
			"Python, Android host, mobile, Docker and release workflows",
			"FTS kept-test absorption",
		]);
	});

	it("has to settle an entry again once the last cell of its row changes", () => {
		const lines = markdown.split("\n");
		const noticed = rows.map(({ id }) => {
			const changed = lines.map((line) =>
				line.startsWith(`| ${id} |`) ? line.replace(/\|\s*$/, "or not |") : line,
			);
			return [...mapProblems(changed.join("\n"), clauses).keys()];
		});
		expect(noticed).toEqual(rows.map(({ id }) => [id]));
	});

	// The gate itself looks for the titles in its run; this finds a renamed one without a run.
	it("names titles that its test files still have, in files that a suite runs", () => {
		expect(named.filter((proof) => !hasTitle(proof))).toEqual([]);
		const packaged = ({ folder }: Suite, file: string): boolean => file.startsWith(`${folder}/`);
		expect(named.filter(({ file }) => !unitSuites.some((suite) => packaged(suite, file)))).toEqual(
			[],
		);
	});

	// Vitest reports a test that has to fail, or that passed only when it was tried again, as passed.
	it("names no file with a test that has to fail or is tried again", () => {
		const settings = unitSuites.flatMap(({ folder }) =>
			["package.json", "vitest.config.ts"].map((file) => `${folder}/${file}`),
		);
		const files = new Set(["vitest.shared.ts", ...settings, ...named.map(({ file }) => file)]);
		const loose = /\.fails\b|\bfails: true\b|\bretry:|--retry\b/;
		expect([...files].filter((file) => loose.test(sourceOf(file)))).toEqual([]);
	});

	it("lists tests that skip themselves only while they are there", () => {
		const gone = selfSkipping.filter(
			({ file, title }) => ![...titlesIn(file).literals].some((text) => title.test(text)),
		);
		expect(gone).toEqual([]);
	});

	// The roadmap asks for both. While they are one version, one run shows both.
	it("runs the plugins on their minimum Node and on the bundled one", () => {
		const minimum = /PLUGIN_NODE_MINIMUM_VERSION = "([\d.]+)"/;
		expect(minimum.exec(sourceOf("packages/protocol/src/plugin-argv.ts"))?.[1]).toBe(
			sourceOf(".node-version").trim(),
		);
	});

	it("names an item of its own row, and what is missing, for each clause that waits", () => {
		const words = (text = ""): string[] => text.split(/[^\w.]+/);
		const wrong = clauses.filter((clause) => {
			if (clause.state !== "waiting") return false;
			const owners = words(rows.find(({ id }) => id === clause.id)?.cells[1]);
			const items = words(clause.item);
			return clause.gap === "" || !items.every((item) => owners.includes(item));
		});
		expect(wrong.map(({ id }) => id)).toEqual([]);
	});
});

describe("the rows of the roadmap", () => {
	const page = (...lines: readonly string[]): string =>
		["## Composed acceptance and coverage", "", ...lines, "", "## Later"].join("\n");

	it.each<[string, readonly string[]]>([
		["an indented row", ["| Clause | Items |", "|---|---|", "| A | M2.1 |", "  | B | M2.2 |"]],
		[
			"a row without its first bar",
			["| Clause | Items |", "|---|---|", "| A | M2.1 |", "B | M2.2 |"],
		],
		["a line without a bar in a table", ["| Clause | Items |", "|---|---|", "| A | M2.1 |", "B"]],
		[
			"a row after an empty line",
			["| Clause | Items |", "|---|---|", "| A | M2.1 |", "", "| B | M2.2 |"],
		],
		["a table without outer bars", ["Clause | Items", ":-- | :-:", "A | M2.1", "B | M2.2"]],
	])("include %s", (_what, lines) => {
		const rows = roadmapClauses(page("Prose | with a bar.", "", ...lines, "", "More prose."));
		expect(rows.map(({ id }) => id)).toEqual(["A", "B"]);
	});

	// What the gate says of an entry with these parts that was made when its row was `settled`.
	function problem(
		head: string,
		row: string,
		parts: readonly string[],
		settled = row,
	): string | undefined {
		const id = row.split("|")[1]?.trim() ?? "";
		const tests = [{ file: "a.test.ts", title: "a" }];
		const table = (line: string): string =>
			page(`| ${head} | Items | Evidence |`, "|---|---|---|", line);
		const clause: Clause = {
			id,
			rest: roadmapClauses(table(settled)).map(restOf).join(),
			state: "proven",
			parts: parts.map((part) => ({ part, tests: part === "bare" ? [] : tests })),
		};
		return mapProblems(table(row), [clause]).get(id);
	}

	const keys = "| Safe keys/names, one lock and no gap; phones postponed | M2.1 | both suites |";
	it.each<[readonly string[], string | undefined]>([
		[["Safe keys", "names", "one lock", "no gap"], undefined],
		[["Safe keys/names, one lock", "no gap"], undefined],
		[["Safe", "keys", "names", "one lock"], "no gap"],
		[["Safe keys", "one lock", "no gap"], "names, one lock and no gap"],
		[["Safe key"], "s/names, one lock and no gap"],
		[["both suites"], "Safe keys/names, one lock and no gap"],
		[[], "Safe keys/names, one lock and no gap"],
	])("ask for every word of a clause's name: %j", (parts, left) => {
		const text = left && `its parts leave out "${left}"`;
		expect(problem("Clause", keys, parts)).toBe(text);
	});

	it("ask for a test of each part", () => {
		expect(problem("Clause", "| Safe bare | M2.1 | |", ["Safe", "bare"])).toBe(
			'no test shows "bare"',
		);
	});

	const theft =
		"| Theft | M2.2–M2.4, M2.26 use locks | Keys plus names; no postponed wipe; the phone is postponed with M8; mail is M3; retained M3/M4 routes |";
	it.each<[readonly string[], string | undefined]>([
		[["use locks", "Keys", "names", "no postponed wipe"], undefined],
		[["use locks", "Keys", "names"], "no postponed wipe"],
		[["Theft"], "use locks; Keys plus names; no postponed wipe"],
	])("ask for the rest of a threat's row: %j", (parts, left) => {
		const text = left && `its parts leave out "${left}"`;
		expect(problem("Threat row", theft, parts)).toBe(text);
	});

	it("ask for a test even if a threat's row says nothing", () => {
		expect(problem("Threat row", "| Theft | M2.2, M2c | |", [])).toBe("the map names no test");
	});

	const settled = "| Safe keys | M2.1 | both suites |";
	it.each([
		["other items", "| Safe keys | M2.1, M2.2 | both suites |"],
		["another acceptance", "| Safe keys | M2.1 | one suite |"],
		["a cell more", "| Safe keys | M2.1 | both suites | M3 |"],
		["a cell less", "| Safe keys | M2.1 |"],
		["its cells in another order", "| Safe keys | both suites | M2.1 |"],
	])("ask to settle an entry again when its row has %s", (_what, row) => {
		expect(problem("Clause", row, ["Safe keys"], settled)).toMatch(
			/^docs\/roadmap\/m2\.md says something else in its row now: .+ "[\da-f]{12}"$/,
		);
	});

	it("leave an entry alone when only the space around the cells of its row changes", () => {
		const row = "|Safe keys|  M2.1|both suites   |";
		expect(problem("Clause", row, ["Safe keys"], settled)).toBeUndefined();
	});
});

describe("elsewhere", () => {
	const test = { file: "a.test.ts", title: "a", fullName: "a", status: "skipped", routed: true };

	it.each([
		["windows", "linux", "Windows"],
		["windows", "win32", undefined],
		["macos", "win32", "macOS"],
		["posix", "win32", "Linux or macOS"],
		["posix", "darwin", undefined],
		["ext4", "darwin", "Linux"],
		// Anything else is something that this machine could have.
		["ext4", "linux", undefined],
		["symlink-privilege", "win32", undefined],
	])("sends a test that requires %s, on %s, to %s", (name, platform, system) => {
		expect(elsewhere({ ...test, requires: [name] }, platform)).toBe(system);
	});

	it("sends a test to the systems that all its tags name, and to none if there is none", () => {
		const on = (...requires: readonly string[]) =>
			["win32", "linux", "darwin"].map((name) => elsewhere({ ...test, requires }, name));
		expect(on("posix", "linux", "symlink-privilege")).toEqual(["Linux", undefined, "Linux"]);
		expect(on("windows", "linux")).toEqual([undefined, undefined, undefined]);
	});

	it("knows the unit tests that skip themselves without a tag, by file and title", () => {
		const file = "packages/bounded-files/test/sharing.test.ts";
		const title = "keeps ordinary POSIX sharing behavior for a stable file";
		const own = { ...test, file, title, requires: [], routed: false };
		expect(elsewhere(own, "win32")).toBe("Linux or macOS");
		expect(elsewhere(own, "linux")).toBeUndefined();
		expect(elsewhere({ ...own, file: "a.test.ts" }, "win32")).toBeUndefined();
		expect(elsewhere({ ...own, title: "a" }, "win32")).toBeUndefined();
	});
});

describe("the m2 step", () => {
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
		// Files on disk besides the two, and files that aren't there though a report may name them.
		readonly also?: readonly string[];
		readonly gone?: readonly string[];
	}

	const dates = "packages/fakes/test/dates.test.ts";
	const timers = "apps/hub/test/clock/timers.heavy.test.ts";
	const units: readonly Suite[] = [
		{ id: "fakes", folder: "packages/fakes" },
		{ id: "hub", folder: "apps/hub" },
	];

	const date: Clause = {
		id: "The date",
		rest: restOf({ cells: ["The date", "M2.1", "fakes"] }),
		state: "proven",
		parts: [{ part: "The date", tests: [{ file: dates, title: "keeps the date" }] }],
	};
	const clock: Clause = {
		id: "The clock",
		rest: restOf({ cells: ["The clock", "M2.7", "fakes and hub"] }),
		state: "proven",
		parts: [
			{
				part: "The clock",
				tests: [
					{ file: dates, title: "starts late" },
					{ file: timers, title: "waits" },
				],
			},
		],
	};
	const tools: Clause = {
		id: "Tool poisoning (postponed for pilot)",
		rest: restOf({ cells: ["Tool poisoning (postponed for pilot)", "M2.20", "later"] }),
		state: "postponed",
		place: "M2.20 Tool host (postponed for pilot)",
	};
	const search: Clause = {
		id: "Search",
		rest: restOf({ cells: ["Search", "M3.3", "with the content"] }),
		state: "outside",
		place: "with the content",
	};
	const small: readonly Clause[] = [date, clock, tools, search];

	const markdown = `# M2 backlog

| Item | Notes |
| --- | --- |
| M2.20 Tool host (postponed for pilot) | the tools |

## Composed acceptance and coverage

### Deliverables

| Deliverable | Items | Evidence |
| --- | --- | --- |
| The date | M2.1 | fakes |
| The clock | M2.7 | fakes and hub |

### Threats

| Threat | Items | Evidence |
| :-- | :-: | --: |
| Tool poisoning (postponed for pilot) | M2.20 | later |
| Search | M3.3 | with the content |

## After the tables

| No clause | M2.2 |
| --- | --- |
| Not one either | M2.2 |
`;

	const kept: Case = { title: "keeps the date" };
	const started: Case = { title: "starts late", groups: ["the clock"] };
	const passing: Readonly<Record<string, Answer>> = {
		fakes: { files: { [dates]: [kept, started] } },
		hub: { files: { "apps/hub/test/store.test.ts": [{ title: "opens" }] } },
		"clock/timers": { files: { [timers]: [{ title: "waits" }] } },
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

	// A tree with the two packages, and a Node that writes the report of the suite it is asked for.
	function workspace(setting: Setting = {}) {
		const root = newRoot();
		const scripts = { test: "vitest run", "test:heavy": "vitest run --mode heavy" };
		for (const { folder } of units) {
			write(path.join(root, folder, "package.json"), JSON.stringify({ scripts }));
		}
		for (const file of [dates, timers, ...(setting.also ?? [])]) {
			if (!setting.gone?.includes(file)) write(path.join(root, file));
		}
		write(path.join(root, roadmap), setting.markdown ?? markdown);
		const calls: { args: readonly string[]; options: RunOptions | undefined }[] = [];
		const node = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			calls.push({ args, options });
			const cwd = options?.cwd ?? "";
			const file = args.find((arg) => arg.endsWith(".heavy.test.ts"));
			const unit = units.find(({ folder }) => path.join(root, folder) === cwd)?.id ?? "";
			const suite = file?.replace(/^test\/|\.heavy\.test\.ts$/g, "") ?? unit;
			const { code = 0, files = {} } = { ...passing, ...setting.answers }[suite] ?? {};
			const output = args.at(-1)?.replace("--outputFile=", "") ?? "";
			if (files !== null) write(path.join(cwd, output), report(root, files));
			return code;
		};
		return { root, ctx: context(root, { node }), calls };
	}

	const runGate = (map: readonly Clause[], ctx: StepContext) =>
		quietly(() => gateStep(map, units).run(ctx));

	// The status and the text that the gate prints for a clause or a suite.
	function printed(output: string, id: string): readonly string[] {
		const lines = output.split("\n").flatMap((line) => {
			const [, status = "", text = ""] = /^ {2}(\w+) +(.+)$/.exec(line) ?? [];
			return text.startsWith(`${id}: `) ? [[status, text.slice(id.length + 2)]] : [];
		});
		expect(lines).toHaveLength(1);
		return lines[0] ?? [];
	}

	it("passes when the run has every title that the map names, and lists the other clauses", async () => {
		const { root, ctx, calls } = workspace();
		const { result, output } = await runGate(small, ctx);
		expect(result).toEqual({ status: "passed" });
		const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
		const tail = ["--reporter=default", "--reporter=json", "--outputFile=.cache/verify-m2.json"];
		const options = (folder: string): RunOptions => ({
			cwd: path.join(root, folder),
			env: { DRAFTYAK_STRICT_SKIPS: "1" },
		});
		expect(calls).toEqual([
			{ args: [vitest, "run", ...tail], options: options("packages/fakes") },
			{ args: [vitest, "run", ...tail], options: options("apps/hub") },
			{
				args: [vitest, "run", "--mode", "heavy", "test/clock/timers.heavy.test.ts", ...tail],
				options: options("apps/hub"),
			},
		]);
		expect(existsSync(path.join(root, "packages/fakes/.cache/verify-m2.json"))).toBe(false);
		expect(printed(output, "fakes")).toEqual(["passed", "packages/fakes: 2 tests"]);
		expect(printed(output, "clock/timers")).toEqual(["passed", `${timers}: 1 test`]);
		expect(printed(output, "The date")).toEqual(["proven", `The date: ${dates} "keeps the date"`]);
		expect(printed(output, "The clock")).toEqual([
			"proven",
			`The clock: ${dates} "starts late", ${timers} "waits"`,
		]);
		expect(printed(output, tools.id)).toEqual([
			"postponed",
			`${roadmap}: "M2.20 Tool host (postponed for pilot)"`,
		]);
		expect(printed(output, "Search")).toEqual(["outside", `${roadmap}: "with the content"`]);
		expect(output).toContain(
			"verify:m2: 2 proven, 0 open, 0 failed, 0 waiting, 1 postponed, 1 outside",
		);
	});

	const away = process.platform === "linux" ? "windows" : "linux";
	const system = process.platform === "linux" ? "Windows" : "Linux";
	const fakes = (cases: readonly Case[], code = 0): Setting => ({
		answers: { fakes: { code, files: { [dates]: cases } } },
	});

	it("lists a test of another system as open, and never counts it as passed", async () => {
		const skipped = { ...kept, status: "skipped", tags: [`requires:${away}`] };
		const { result, output } = await runGate(small, workspace(fakes([skipped, started])).ctx);
		expect(result).toEqual({ status: "passed" });
		expect(printed(output, "fakes")).toEqual([
			"passed",
			`packages/fakes: 1 test, 1 open on ${process.platform}`,
		]);
		expect(printed(output, system)).toEqual(["open", `${dates}: keeps the date`]);
		expect(printed(output, "The date")).toEqual([
			"open",
			`needs another system: ${dates} "keeps the date" (${system})`,
		]);
		expect(output).toContain("verify:m2: 1 proven, 1 open, 0 failed");
	});

	it.each<[string, Setting, string, string, string]>([
		[
			"a removed test title",
			fakes([started]),
			"failed: The date",
			"The date",
			`${dates} has no test "keeps the date"`,
		],
		[
			"a proof that is only a group's title",
			fakes([kept, { title: "is a function", groups: ["starts late"] }]),
			"failed: The clock",
			"The clock",
			`${dates} has no test "starts late"`,
		],
		[
			"a skipped proof",
			fakes([{ ...kept, status: "skipped" }, started]),
			"failed: fakes, The date",
			"The date",
			`${dates}: "keeps the date" is skipped`,
		],
		[
			"a proof that this machine lacks a right for",
			fakes([{ ...kept, status: "skipped", tags: ["requires:symlink-privilege"] }, started]),
			"failed: fakes, The date",
			"fakes",
			"packages/fakes: 1 of 2 tests failed or were skipped",
		],
		[
			"a proof whose tags name two systems",
			fakes([
				{ ...kept, status: "skipped", tags: ["requires:windows", "requires:linux"] },
				started,
			]),
			"failed: fakes, The date",
			"The date",
			`${dates}: "keeps the date" is skipped`,
		],
		[
			"a failed proof",
			fakes([{ ...kept, status: "failed" }, started], 1),
			"failed: fakes, The date",
			"The date",
			`${dates}: "keeps the date" is failed`,
		],
		[
			"one of two tests with a proof's title to do",
			fakes([kept, started, { ...started, groups: ["the calendar"], status: "todo" }]),
			"failed: fakes, The clock",
			"The clock",
			`${dates}: "the calendar starts late" is todo`,
		],
		[
			"a skipped test that proves nothing",
			fakes([kept, started, { title: "is late", status: "skipped" }]),
			"failed: fakes",
			"fakes",
			"packages/fakes: 1 of 3 tests failed or were skipped",
		],
		[
			"a suite without a test for this system",
			{
				answers: {
					hub: {
						files: {
							"apps/hub/test/store.test.ts": [
								{ title: "opens", status: "skipped", tags: [`requires:${away}`] },
							],
						},
					},
				},
			},
			"failed: hub",
			"hub",
			"apps/hub: a tag skipped every test",
		],
		[
			"an empty suite",
			{ answers: { fakes: { files: {} } } },
			"failed: fakes, The date, The clock",
			"fakes",
			"packages/fakes: the run covered no file",
		],
		[
			"a file without tests",
			{
				answers: {
					fakes: { files: { [dates]: [kept, started], "packages/fakes/a.test.ts": [] } },
				},
			},
			"failed: fakes",
			"fakes",
			"packages/fakes: no tests in packages/fakes/a.test.ts",
		],
		[
			"a fast test file that a suite leaves out",
			{
				also: [
					"packages/fakes/node_modules/theirs/test/their.test.ts",
					"packages/fakes/test/leap.test.tsx",
				],
			},
			"failed: fakes",
			"fakes",
			"packages/fakes: the run left out packages/fakes/test/leap.test.tsx",
		],
		[
			"a suite that runs a third of its files",
			{ also: ["packages/fakes/test/leap.test.ts", "packages/fakes/src/zone.test.ts"] },
			"failed: fakes",
			"fakes",
			"packages/fakes: the run left out packages/fakes/src/zone.test.ts and 1 more",
		],
		[
			"a suite without a report",
			{ answers: { fakes: { files: null } } },
			"failed: fakes, The date, The clock",
			"The date",
			`no suite ran a test of ${dates}`,
		],
		[
			"an error outside the tests",
			fakes([kept, started], 1),
			"failed: fakes",
			"fakes",
			"packages/fakes: exit code 1",
		],
		[
			"a slow run of another file",
			{
				answers: {
					"clock/timers": { files: { "apps/hub/test/a.heavy.test.ts": [{ title: "waits" }] } },
				},
			},
			"failed: clock/timers, The clock",
			"clock/timers",
			`${timers}: the run covered apps/hub/test/a.heavy.test.ts`,
		],
		[
			"a proof whose file is gone",
			{ gone: [timers] },
			"failed: The clock",
			"The clock",
			`${timers} doesn't exist`,
		],
		[
			"a proven clause without a test",
			{ map: [{ ...date, parts: [{ part: "The date", tests: [] }] }, clock, tools, search] },
			"failed: The date",
			"The date",
			'no test shows "The date"',
		],
		[
			"a proven clause whose parts leave out some of its words",
			{ map: [{ ...date, parts: [] }, clock, tools, search] },
			"failed: The date",
			"The date",
			'its parts leave out "The date"',
		],
		[
			"a clause that the roadmap doesn't have",
			{ map: [...small, { ...date, id: "The month" }] },
			"failed: The month",
			"The month",
			`${roadmap} has no such clause`,
		],
		[
			"a clause that the map doesn't have",
			{ map: [date, clock, tools] },
			"failed: Search",
			"Search",
			"the map has no entry for it",
		],
		[
			"a clause listed twice",
			{ map: [...small, date] },
			"failed: The date",
			"The date",
			"twice in the map",
		],
		[
			"a clause that is twice in the roadmap",
			{
				gone: [timers],
				markdown: markdown.replace("| The clock |", "| The date |"),
				map: [date, tools, search],
			},
			"failed: The date",
			"The date",
			`twice in ${roadmap}`,
		],
		[
			"a row that says something else than when its entry was settled",
			{ markdown: markdown.replace("| M2.1 | fakes |", "| M2.1 | the hub |") },
			"failed: The date",
			"The date",
			`${roadmap} says something else in its row now: settle this entry again and give it "1c7d9877aeee"`,
		],
		[
			"a postponed clause marked as proven",
			{ map: [date, clock, { ...date, id: tools.id }, search] },
			`failed: ${tools.id}`,
			tools.id,
			`${roadmap} postpones it, so it can't be proven`,
		],
		[
			"a clause that only the map postpones",
			{ map: [{ ...tools, id: "The date" }, clock, tools, search] },
			"failed: The date",
			"The date",
			`${roadmap} doesn't postpone it`,
		],
		[
			"a place that the roadmap doesn't have",
			{ map: [date, clock, { ...tools, place: "M2.99 (postponed)" }, search] },
			`failed: ${tools.id}`,
			tools.id,
			`${roadmap} doesn't say "M2.99 (postponed)"`,
		],
		[
			"a place outside the milestone that is about another row",
			{ map: [date, clock, tools, { ...search, place: "fakes and hub" }] },
			"failed: Search",
			"Search",
			"its place is in another row",
		],
		[
			"a place outside the milestone that is only an item",
			{ map: [date, clock, tools, { ...search, place: "M3.3" }] },
			"failed: Search",
			"Search",
			"its place names an item and gives no reason",
		],
	])("fails on %s", async (_what, setting, reason, id, detail) => {
		const { result, output } = await runGate(setting.map ?? small, workspace(setting).ctx);
		expect(result).toEqual({ status: "failed", reason });
		expect(printed(output, id)).toEqual(["failed", detail]);
	});

	it("fails while clauses wait for a test, and names the item and the gap", async () => {
		const gap = { state: "waiting", item: "M2.1", gap: "the date isn't kept" } as const;
		const { id, rest } = date;
		const waits: Clause = { ...gap, id, rest, tests: [{ file: dates, title: kept.title }] };
		const late: Clause = { ...gap, id: clock.id, rest: clock.rest, item: "M2.7", tests: [] };
		const { ctx } = workspace({ gone: [timers] });
		const both = await runGate([waits, late, tools, search], ctx);
		expect(both.result).toEqual({ status: "failed", reason: "2 clauses wait for a test" });
		expect(printed(both.output, "The date")).toEqual(["waiting", "M2.1: the date isn't kept"]);
		expect(both.output).toContain("0 proven, 0 open, 0 failed, 2 waiting");
		const one = await runGate([waits, clock, tools, search], workspace().ctx);
		expect(one.result).toEqual({ status: "failed", reason: "1 clause waits for a test" });

		// The tests that it has so far still have to pass.
		const broken = await runGate([waits, clock, tools, search], workspace(fakes([started])).ctx);
		expect(broken.result).toEqual({ status: "failed", reason: "failed: The date" });
	});

	it("runs a file that a clause waits for as soon as it is there, and says so", async () => {
		const file = "apps/hub/test/new.heavy.test.ts";
		const waits: Clause = {
			id: date.id,
			rest: date.rest,
			state: "waiting",
			item: "M2.1",
			gap: "no test keeps the date",
			tests: [],
			files: [file],
		};
		const map = [waits, clock, tools, search];
		const reason = "1 clause waits for a test";
		const before = await runGate(map, workspace().ctx);
		expect(before.result).toEqual({ status: "failed", reason });
		expect(printed(before.output, "The date")[1]).toBe("M2.1: no test keeps the date");

		const answers = { new: { files: { [file]: [{ title: "keeps it" }] } } };
		const { result, output } = await runGate(map, workspace({ also: [file], answers }).ctx);
		expect(result).toEqual({ status: "failed", reason });
		expect(printed(output, "new")).toEqual(["passed", `${file}: 1 test`]);
		expect(printed(output, "The date")[1]).toBe(
			`M2.1: no test keeps the date; ${file} is there now: read it and settle this entry`,
		);
	});

	it("fails on a slow test file that no entry names", async () => {
		const unnamed = ["apps/hub/test/new.heavy.test.ts", "packages/fakes/test/a.heavy.test.tsx"];
		const fast = "apps/hub/test/new.test.ts";
		const others = [
			fast,
			"apps/hub/node_modules/theirs/test/their.heavy.test.ts",
			"packages/other/test/other.heavy.test.ts",
		];
		const answers = { hub: { files: { [fast]: [{ title: "is fast" }] } } };
		const { ctx } = workspace({ also: [...unnamed, ...others], answers });
		expect((await runGate(small, ctx)).result).toEqual({
			status: "failed",
			reason: unnamed.map((file) => `no entry names ${file}`).join("; "),
		});
	});

	it("doesn't take the report of an earlier run for this one", async () => {
		const { root, ctx } = workspace({ answers: { fakes: { files: null } } });
		const stale = report(root, { [dates]: [kept, started] });
		write(path.join(root, "packages/fakes/.cache/verify-m2.json"), stale);
		const { result, output } = await runGate(small, ctx);
		expect(result).toEqual({ status: "failed", reason: "failed: fakes, The date, The clock" });
		expect(printed(output, "fakes")[1]).toBe("packages/fakes: no test report (exit code 0)");
	});

	it("runs the other suites when one can't start", async () => {
		const { root, ctx, calls } = workspace();
		write(path.join(root, "packages/fakes/package.json"), '{ "scripts": {} }');
		write(path.join(root, "apps/hub/package.json"), '{ "scripts": { "test": "node a.ts" } }');
		const removed = await runGate(small, ctx);
		expect(removed.result).toEqual({
			status: "failed",
			reason: "failed: fakes, hub, clock/timers, The date, The clock",
		});
		expect(printed(removed.output, "fakes")[1]).toBe(
			"packages/fakes: packages/fakes has no test script",
		);
		expect(printed(removed.output, "hub")[1]).toBe(
			"apps/hub: the test script of apps/hub doesn't start vitest",
		);
		expect(calls).toHaveLength(0);

		const node = () => Promise.reject(new Error("spawn EPERM"));
		const { result, output } = await runGate(small, { ...workspace().ctx, node });
		expect(result).toMatchObject({ status: "failed" });
		expect(printed(output, "clock/timers")[1]).toBe(`${timers}: spawn EPERM`);
	});

	it("reads real Vitest reports of both tiers", async () => {
		const { root, ctx } = workspace();
		const tests = {
			[dates]: `describe("the clock", () => {
	it("starts late", () => {});
	it.each([1, 2])("starts at %s", () => {});
});
it("keeps the date", () => {});
`,
			"apps/hub/test/store.test.ts": 'it("opens", () => {});\n',
			"apps/hub/test/leap.test.ts": 'it("leaps", () => {});\n',
			[timers]: `it("waits", () => {});
it("sleeps", { tags: ["requires:${away}"] }, () => {});
it.skip("wakes", () => {});
`,
		};
		const shared = pathToFileURL(path.join(repo, "vitest.shared.ts")).href;
		const config = `import { heavyVitestConfig } from ${JSON.stringify(shared)};
export default (env) => {
	const { test, ...config } = heavyVitestConfig(env);
	const exclude = [...test.exclude, "**/leap.test.ts"];
	return { ...config, test: { ...test, exclude, globals: true } };
};
`;
		for (const [file, source] of Object.entries(tests)) write(path.join(root, file), source);
		for (const { folder } of units) write(path.join(root, folder, "vitest.config.mjs"), config);

		// A clean child: no outer Vitest state, colours or CI behaviour.
		const inherited = /^(?:VITEST|TEST$|NODE_ENV$|FORCE_COLOR$|GITHUB_ACTIONS$|CI$)/i;
		const clean = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !inherited.test(name)),
		);
		const manifest = createRequire(import.meta.url).resolve("vitest/package.json");
		const vitest = path.join(path.dirname(manifest), "vitest.mjs");
		const child = stepContext(m2Profile(), undefined, clean);
		const node = async (args: readonly string[], options?: RunOptions): Promise<number> => {
			const words = [vitest, ...args.slice(1), "--configLoader", "native"];
			return (await child.capture(process.execPath, words, options)).code;
		};
		const { result, output } = await runGate(small, { ...ctx, node });
		expect(result).toEqual({ status: "failed", reason: "failed: hub, clock/timers" });
		expect(printed(output, "fakes")).toEqual(["passed", "packages/fakes: 4 tests"]);
		expect(printed(output, "hub")).toEqual([
			"failed",
			"apps/hub: the run left out apps/hub/test/leap.test.ts",
		]);
		expect(printed(output, "clock/timers")).toEqual([
			"failed",
			`${timers}: 1 of 3 tests failed or were skipped`,
		]);
		expect(output).toContain(`verify:m2: skipped: ${timers}: wakes`);
		expect(printed(output, system)).toEqual(["open", `${timers}: sleeps`]);
		expect(printed(output, "The date")[0]).toBe("proven");
		expect(printed(output, "The clock")[0]).toBe("proven");
	}, 120_000);
});
