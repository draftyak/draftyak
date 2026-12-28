import { expect, test } from "vitest";
import type { CountsReport, FileCounts } from "../../../vitest.shared.ts";
import {
	type RunEnd,
	type RunFault,
	runFaults,
	type StepVerdict,
	stepVerdict,
	suiteRuns,
	unprovedSteps,
	type WorkspacePackage,
} from "../src/runbook-fake.ts";
import { ownerItem, type StepSuites } from "../src/runbook-suites.ts";

const scripts = { test: "vitest run", "test:heavy": "vitest run --mode heavy" };
const one: WorkspacePackage = { folder: "apps/one", name: "@fixture/one", scripts };
const two: WorkspacePackage = { folder: "apps/two", name: "@fixture/two", scripts };
const workspace: WorkspacePackage = { folder: "", name: "", scripts };
const files = ["apps/one/test/a.test.ts", "apps/one/test/b.test.ts"];
const run = { owner: one, script: "test", files } as const;
const clean: FileCounts = {
	file: "",
	state: "passed",
	errors: 0,
	passed: 1,
	failed: 0,
	skipped: 0,
	todo: 0,
};
const finished: RunEnd = { code: 0, timedOut: false };

/** What a run of both files reports; `second` changes the counts of the second file. */
function counts(
	change: Partial<CountsReport> = {},
	second: Partial<FileCounts> = {},
): CountsReport {
	return {
		version: 1,
		tier: "unit",
		optIn: false,
		root: "apps/one",
		reason: "passed",
		unhandledErrors: 0,
		files: files.map((file, index) => ({ ...clean, file, ...(index === 1 ? second : {}) })),
		...change,
	};
}

test("a run passes only when every named file ran a test and skipped none", () => {
	expect(runFaults(run, finished, [counts()])).toEqual([]);
	// A test may start Vitest itself; its report is another package's or tier's.
	const inner = [counts({ root: "apps/two" }), counts({ tier: "heavy" })];
	expect(runFaults(run, finished, [...inner, counts()])).toEqual([]);
});

test.each([
	{ name: "a failed test", end: { code: 1 }, second: { failed: 1 }, why: `failed in ${files[1]}` },
	{
		name: "a file that broke",
		end: { code: 1 },
		second: { errors: 1 },
		why: `failed in ${files[1]}`,
	},
	{
		name: "a suite whose setup broke, so that its tests were skipped",
		end: { code: 1 },
		change: { reason: "failed" },
		second: { state: "failed", skipped: 2 },
		why: `failed in ${files[1]}`,
	},
	{
		name: "a failure that the exit code hides",
		end: { code: 0 },
		second: { failed: 1 },
		why: `failed in ${files[1]}`,
	},
	{
		name: "an error between the tests",
		end: { code: 1 },
		change: { unhandledErrors: 1 },
		why: "had an error outside its tests",
	},
	{
		name: "an interrupted run",
		end: { code: 1 },
		change: { reason: "interrupted" },
		second: { skipped: 1 },
		why: "was interrupted",
	},
	{ name: "an exit code of its own", end: { code: 3 }, why: "ended with exit code 3" },
	{
		name: "a failure without a place",
		end: { code: 0 },
		change: { reason: "failed" },
		why: "reported a failure",
	},
	{ name: "a killed process", end: { code: null }, why: "was killed" },
	{ name: "the time limit", end: { code: 0, timedOut: true }, why: "ran past its time limit" },
])("a run fails with $name", ({ end, change, second, why }) => {
	const faults = runFaults(run, { ...finished, ...end }, [counts(change, second)]);
	expect(faults).toEqual([{ kind: "failed", reason: `@fixture/one test ${why}` }]);
});

test("a run without its counts fails, or is refused when its exit code claims a pass", () => {
	const refused = [{ kind: "refused", reason: "@fixture/one test didn't report one test run" }];
	for (const reports of [[], [counts(), counts()], [counts({ tier: "heavy" })]]) {
		expect(runFaults(run, finished, reports)).toEqual(refused);
		expect(runFaults(run, { ...finished, code: 1 }, reports)).toEqual([
			{ kind: "failed", reason: "@fixture/one test ended with exit code 1" },
		]);
	}
});

test.each([
	{ name: "is missing", second: { file: "apps/one/test/c.test.ts" }, why: "ran no test" },
	{ name: "ran none of its tests", second: { passed: 0 }, why: "ran no test" },
	{ name: "was skipped as a whole", second: { passed: 0, skipped: 2 }, why: "ran no test" },
	{ name: "skipped a test", second: { skipped: 1 }, why: "skipped a test" },
	{ name: "has a test to write", second: { todo: 1 }, why: "skipped a test" },
])("a run is refused when a named file $name", ({ second, why }) => {
	// A strict slow run turns the same skip into exit code 1.
	for (const code of [0, 1])
		expect(runFaults(run, { code, timedOut: false }, [counts({}, second)])).toEqual([
			{ kind: "refused", reason: `${files[1]} ${why}` },
		]);
});

test("a run that finds no file is refused, though Vitest ends it with exit code 1", () => {
	expect(
		runFaults(run, { ...finished, code: 1 }, [counts({ reason: "failed", files: [] })]),
	).toEqual(files.map((file) => ({ kind: "refused", reason: `${file} ran no test` })));
});

function step(tests: readonly string[], items: readonly string[]): StepSuites {
	return {
		step: 3,
		proved:
			tests.length === 0
				? []
				: tests.map((file) => ({ clause: file, tests: { [file]: ["a title"] } })),
		open: items.map((item, index) => ({ clause: `open ${index}`, item })),
	};
}

test("a step's suites run once each, by package and script, the slow ones last", () => {
	const slow = "apps/one/test/c.heavy.test.ts";
	const other = "apps/two/test/a.test.ts";
	const suites = step([slow, other, ...files, slow, other], []);
	expect(suiteRuns(suites, [workspace, one, two])).toEqual([
		run,
		{ owner: one, script: "test:heavy", files: [slow] },
		{ owner: two, script: "test", files: [other] },
	]);
	expect(suiteRuns(step([], ["M4.10"]), [workspace, one, two])).toEqual([]);
});

const failure: RunFault = { kind: "failed", reason: "it failed" };
const refusal: RunFault = { kind: "refused", reason: "it skipped a test" };
const suites = step(files, []);
test.each<{ name: string; verdict: StepVerdict; outcome?: string; reasons: string[] }>([
	{
		name: "passed with every clause proved",
		verdict: stepVerdict(suites, [], []),
		outcome: "fake-passed",
		reasons: [],
	},
	{
		name: "passed with every clause proved but a postponed one",
		verdict: stepVerdict({ ...suites, postponed: ["more is postponed"] }, [], []),
		outcome: "fake-passed",
		reasons: [],
	},
	{
		name: "waits for a real machine with only the owner's clauses open",
		verdict: stepVerdict(step(files, [ownerItem]), [], []),
		outcome: "real-machine-pending",
		reasons: [`1 clause waits for ${ownerItem}`],
	},
	{
		name: "has no outcome while another clause is open",
		verdict: stepVerdict(step(files, ["M4.10", ownerItem, "M4.10"]), [], []),
		reasons: ["2 clauses wait for M4.10", `1 clause waits for ${ownerItem}`],
	},
	{
		name: "has no outcome without a suite",
		verdict: stepVerdict(step([], [ownerItem]), [], []),
		reasons: ["no suite proves any of it yet", `1 clause waits for ${ownerItem}`],
	},
	{
		name: "has no outcome while a slow suite is left out",
		verdict: stepVerdict(suites, [], [{ owner: one, script: "test:heavy", files: ["slow"] }]),
		reasons: ["slow needs --slow"],
	},
	{
		name: "has no outcome after a refused run",
		verdict: stepVerdict(suites, [refusal], []),
		reasons: ["it skipped a test"],
	},
	{
		name: "failed with a failed run, whatever else is open",
		verdict: stepVerdict(step(files, ["M4.10"]), [refusal, failure], []),
		outcome: "fake-failed",
		reasons: ["it skipped a test", "it failed", "1 clause waits for M4.10"],
	},
])("a step $name", ({ verdict, outcome, reasons }) => {
	expect(verdict).toEqual({ step: 3, outcome, reasons });
});

test("a step without an entry or with an open clause is unproved", () => {
	expect([...unprovedSteps([suites])]).toEqual([1, 2, 4, 6, 7, 9, 12]);
	const partly = { ...suites, postponed: ["more is postponed"] };
	expect(unprovedSteps([partly])).toEqual(unprovedSteps([suites]));
	expect([...unprovedSteps([step(files, [ownerItem])])]).toEqual([1, 2, 3, 4, 6, 7, 9, 12]);
});
