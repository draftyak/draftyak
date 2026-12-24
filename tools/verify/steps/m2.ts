import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Clause, clauses, type Proof, type System, selfSkipping } from "../lib/m2-clauses.ts";
import type { Step, StepContext } from "../lib/registry.ts";
import {
	runSuite,
	type Suite,
	type SuiteRun,
	type SuiteTest,
	slashed,
} from "../lib/suite-report.ts";

const label = "verify:m2";
const roadmap = "docs/roadmap/m2.md";
const coverage = "## Composed acceptance and coverage";
const slow = ".heavy.test.ts";

// The unit tiers of M2's packages. The slow files that the map names join them one by one.
export const unitSuites: readonly Suite[] = Object.freeze([
	{ id: "hub", folder: "apps/hub" },
	{ id: "cli", folder: "apps/cli" },
	{ id: "bounded-files", folder: "packages/bounded-files" },
	{ id: "fake-commercial", folder: "packages/fake-commercial" },
	{ id: "egress-recorder", folder: "tools/egress-recorder" },
]);

interface Row {
	readonly id: string;
	readonly text: string;
}

// The rows of all tables below the heading that composes M2's acceptance: the deliverables, the
// acceptance and suites, the threats, and the CI obligations. A row goes by its first cell.
export function roadmapClauses(markdown: string): Row[] {
	const rows: Row[] = [];
	let within = false;
	let header = false;
	for (const line of markdown.split(/\r?\n/)) {
		if (line.startsWith("## ")) within = line === coverage;
		if (!within || !line.startsWith("|")) {
			header = false;
			continue;
		}
		const id = line.split(/(?<!\\)\|/)[1]?.trim() ?? "";
		if (header && !/^:?-+:?$/.test(id)) rows.push({ id, text: line });
		header = true;
	}
	return rows;
}

const repeated = (ids: readonly string[]): string[] =>
	ids.filter((id, index) => ids.indexOf(id) !== index);

// "Postponed" in a row's name postpones the row. Further on in the row it is only about a part.
const isPostponed = ({ id }: Row): boolean =>
	/^postponed for pilot\b|\(postponed for pilot\)$/i.test(id);

function placeProblem(markdown: string, row: Row, clause: Clause): string | undefined {
	if (isPostponed(row) && clause.state !== "postponed") {
		return `${roadmap} postpones it, so it can't be ${clause.state}`;
	}
	if (!("place" in clause)) return undefined;
	const { state, place } = clause;
	if (!markdown.includes(place)) return `${roadmap} doesn't say "${place}"`;
	if (state === "postponed" && !(isPostponed(row) && /postponed/i.test(place))) {
		return `${roadmap} doesn't postpone it`;
	}
	return state === "outside" && !row.text.includes(place)
		? "its place is in another row"
		: undefined;
}

// Where the map and the roadmap disagree, by clause id.
export function mapProblems(markdown: string, map: readonly Clause[]): ReadonlyMap<string, string> {
	const rows = roadmapClauses(markdown);
	const problems = new Map<string, string>();
	for (const row of rows) {
		const clause = map.find(({ id }) => id === row.id);
		const problem = clause ? placeProblem(markdown, row, clause) : "the map has no entry for it";
		if (problem !== undefined) problems.set(row.id, problem);
	}
	for (const { id } of map) {
		if (!rows.some((row) => row.id === id)) problems.set(id, `${roadmap} has no such clause`);
	}
	for (const id of repeated(rows.map((row) => row.id))) problems.set(id, `twice in ${roadmap}`);
	for (const id of repeated(map.map((clause) => clause.id))) problems.set(id, "twice in the map");
	return problems;
}

const testsOf = (clause: Clause): readonly Proof[] => ("tests" in clause ? clause.tests : []);
const awaited = (clause: Clause): readonly string[] =>
	clause.state === "waiting" ? (clause.files ?? []) : [];

const namedFiles = (map: readonly Clause[]): string[] => [
	...new Set(
		map.flatMap((clause) => [...testsOf(clause).map(({ file }) => file), ...awaited(clause)]),
	),
];

// The unit tiers, then each slow file that the map names and that is there.
export function suitesFor(
	root: string,
	map: readonly Clause[],
	units: readonly Suite[] = unitSuites,
): Suite[] {
	const files = namedFiles(map)
		.filter((file) => file.endsWith(slow) && existsSync(path.join(root, file)))
		.toSorted();
	const heavy = units.flatMap(({ folder }) =>
		files
			.filter((file) => file.startsWith(`${folder}/`))
			.map((file) => {
				const own = file.slice(folder.length + 1);
				return { id: own.replace(/^test\//, "").slice(0, -slow.length), folder, file: own };
			}),
	);
	return [...units, ...heavy];
}

// The slow files of M2's packages that no entry of the map names.
export function filesLeftOut(
	root: string,
	map: readonly Clause[],
	units: readonly Suite[] = unitSuites,
): string[] {
	const named = new Set(namedFiles(map));
	const patterns = units.map(({ folder }) => `${folder}/**/*.heavy.test.{ts,tsx}`);
	return globSync(patterns, { cwd: root, exclude: ["**/node_modules", "**/target"] })
		.map(slashed)
		.filter((file) => !named.has(file))
		.toSorted();
}

const systems: Readonly<Record<System, string>> = {
	win32: "Windows",
	linux: "Linux",
	darwin: "macOS",
};

// Where a requires: tag can hold. Any other tag names something this machine could have.
const tagged: Readonly<Record<string, readonly System[]>> = {
	windows: ["win32"],
	linux: ["linux"],
	ext4: ["linux"],
	macos: ["darwin"],
	posix: ["linux", "darwin"],
};

// The systems a test belongs to, unless this is one of them.
export function elsewhere(
	{ file, title, requires }: SuiteTest,
	platform: string = process.platform,
): string | undefined {
	const untagged = selfSkipping.filter((test) => test.file === file && test.title.test(title));
	const on = [...requires.map((name) => tagged[name]), ...untagged.map((test) => test.on)];
	return on
		.find((list) => list !== undefined && !list.some((system) => system === platform))
		?.map((system) => systems[system])
		.join(" or ");
}

const isOpen = (test: SuiteTest): boolean =>
	test.status === "skipped" && elsewhere(test) !== undefined;

interface Verdict {
	readonly status: Clause["state"] | "open" | "failed";
	readonly detail: string;
}

const failed = (detail: string): Verdict => ({ status: "failed", detail });

interface Lookup {
	readonly problems: readonly string[];
	// The proof's tests that belong to another system than this one.
	readonly open: readonly SuiteTest[];
}

function lookUp(root: string, { file, title }: Proof, tests: readonly SuiteTest[]): Lookup {
	const problem = (text: string): Lookup => ({ problems: [text], open: [] });
	if (!existsSync(path.join(root, file))) return problem(`${file} doesn't exist`);
	const ran = tests.filter((test) => test.file === file);
	if (ran.length === 0) return problem(`no suite ran a test of ${file}`);
	const matching = ran.filter((test) => test.title === title || test.fullName === title);
	if (matching.length === 0) return problem(`${file} has no test "${title}"`);
	const problems = matching
		.filter((test) => test.status !== "passed" && !isOpen(test))
		.map(({ status, fullName }) => `${file}: "${fullName}" is ${status}`);
	return { problems, open: matching.filter(isOpen) };
}

function settle(root: string, clause: Clause, tests: readonly SuiteTest[]): Verdict {
	const lookups = testsOf(clause).map((proof) => lookUp(root, proof, tests));
	const problems = lookups.flatMap((lookup) => lookup.problems);
	if (problems.length > 0) return failed([...new Set(problems)].join("; "));
	switch (clause.state) {
		case "proven": {
			if (clause.tests.length === 0) return failed("the map names no test");
			const open = lookups.flatMap((lookup) => lookup.open);
			if (open.length > 0) {
				const waits = open.map((test) => `${test.file} "${test.title}" (${elsewhere(test)})`);
				return { status: "open", detail: `needs another system: ${waits.join("; ")}` };
			}
			return {
				status: "proven",
				detail: clause.tests.map(({ file, title }) => `${file} "${title}"`).join("; "),
			};
		}
		case "waiting": {
			const there = awaited(clause).filter((file) => existsSync(path.join(root, file)));
			const news = there.map((file) => `; ${file} is there now: read it and settle this entry`);
			return { status: "waiting", detail: `${clause.item}: ${clause.gap}${news.join("")}` };
		}
		case "postponed":
		case "outside":
			return { status: clause.state, detail: `${roadmap}: "${clause.place}"` };
	}
}

async function run(ctx: StepContext, suite: Suite): Promise<SuiteRun> {
	try {
		return await runSuite(ctx, suite, "m2", isOpen);
	} catch (error) {
		return { tests: [], problem: error instanceof Error ? error.message : String(error) };
	}
}

function summary({ tests, problem }: SuiteRun): string {
	const passed = tests.filter(({ status }) => status === "passed").length;
	const open = tests.filter(isOpen).length;
	const rest = open === 0 ? "" : `, ${open} open on ${process.platform}`;
	return problem ?? `${passed} ${passed === 1 ? "test" : "tests"}${rest}`;
}

const print = (status: string, id: string, detail: string): void =>
	console.log(`  ${status.padEnd(9)}  ${id}: ${detail}`);

const counted = (count: number, one: string, many: string): string =>
	`${count} ${count === 1 ? one : many}`;

// M2's suites, one at a time, then what they show for each clause. The step fails when a suite
// fails, is empty or skips a test that belongs to this system, when a proof isn't in the run, when
// no entry names a slow test file, and while an entry waits. Tests of another system are listed as
// open and never count as passed: the gate needs a run on each system.
export function gateStep(
	map: readonly Clause[] = clauses,
	units: readonly Suite[] = unitSuites,
): Step {
	return {
		name: "m2",
		// After the heavy tests of verify:m1 (45).
		order: 47,
		profiles: [],
		async run(ctx) {
			const problems = mapProblems(readFileSync(path.join(ctx.root, roadmap), "utf8"), map);
			const reasons = filesLeftOut(ctx.root, map, units).map((file) => `no entry names ${file}`);
			const runs: (SuiteRun & { readonly suite: Suite })[] = [];
			for (const suite of suitesFor(ctx.root, map, units)) {
				console.log(`\n${label}: ${suite.id}`);
				runs.push({ ...(await run(ctx, suite)), suite });
			}
			const tests = runs.flatMap((result) => result.tests);
			const verdicts = new Map<string, Verdict>();
			for (const clause of map) verdicts.set(clause.id, settle(ctx.root, clause, tests));
			for (const [id, problem] of problems) verdicts.set(id, failed(problem));

			console.log(`\n${label}: ${runs.length} suites`);
			for (const result of runs) {
				const { id, folder, file } = result.suite;
				const place = file === undefined ? folder : `${folder}/${file}`;
				const status = result.problem === undefined ? "passed" : "failed";
				print(status, id, `${place}: ${summary(result)}`);
			}
			const open = tests.filter(isOpen);
			if (open.length > 0) {
				console.log(
					`${label}: ${counted(open.length, "test", "tests")} open on ${process.platform}`,
				);
				for (const test of open) {
					print("open", elsewhere(test) ?? "", `${test.file}: ${test.fullName}`);
				}
			}
			console.log(`${label}: ${verdicts.size} clauses`);
			for (const [id, { status, detail }] of verdicts) print(status, id, detail);
			const having = (status: Verdict["status"]): string[] =>
				[...verdicts].filter(([, verdict]) => verdict.status === status).map(([id]) => id);
			const states = ["proven", "open", "failed", "waiting", "postponed", "outside"] as const;
			console.log(
				`${label}: ${states.map((state) => `${having(state).length} ${state}`).join(", ")}`,
			);

			const broken = runs.filter(({ problem }) => problem !== undefined);
			const failures = [...broken.map(({ suite }) => suite.id), ...having("failed")];
			const waiting = having("waiting").length;
			if (failures.length > 0) reasons.push(`failed: ${failures.join(", ")}`);
			if (waiting > 0)
				reasons.push(`${counted(waiting, "clause waits", "clauses wait")} for a test`);
			return reasons.length === 0
				? { status: "passed" }
				: { status: "failed", reason: reasons.join("; ") };
		},
	};
}

export const step: Step = gateStep();
