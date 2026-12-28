import { reservedWord, type TestTier, testTier } from "../../../reserved-tests.ts";
import { runbookSteps, targets } from "./runbook.ts";
import type { StepSuites } from "./runbook-suites.ts";
import { findTests, taggedTargets } from "./threats.ts";

/** A package of the workspace; the root's folder and name are "". */
export interface WorkspacePackage {
	readonly folder: string;
	readonly name: string;
	readonly scripts: Readonly<Record<string, string>>;
}

/** What one checkout says about the steps and their suites. */
export interface SuiteSource {
	/** The runbook's text of each retained step. */
	readonly procedures: ReadonlyMap<number, readonly string[]>;
	readonly packages: readonly WorkspacePackage[];
	/** A tracked file's text, or undefined when the checkout tracks no such file. */
	text(file: string): string | undefined;
}

type SuiteScript = "test" | "test:heavy";

// Live and device suites need an account or a phone, so they are no part of a fake walkthrough.
const tierScripts: Readonly<Partial<Record<TestTier, SuiteScript>>> = {
	unit: "test",
	heavy: "test:heavy",
};
const suiteFile =
	/^(?:apps|packages|plugins|tools)\/(?:[\w@-][\w@.-]*\/)+[\w@-][\w@.-]*\.test\.tsx?$/;
const backlogItem = /^M\d+[a-z]?\.\d+[a-z]?$/;
// A skipped test anywhere in a named file refuses its run, so none may be there on any target.
const switchedOff =
	/^[ \t]*(?:describe|suite|test|it)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf|only)\b/m;
// Such a test passes on that target without having checked anything, and no count tells.
const returnsEarly = /\bif \([^;{}]*\bplatform\b[^;{}]*\)\s*(?:\{[^{}]*)?\breturn\b/;
// The first line of a suite, or of its function when the call is wrapped. In another block, such as a
// condition, a test can be missing on some targets, and no run there would tell.
const plainSuite =
	/^(?:(?:describe|suite)(?:\.(?:each|for|concurrent|sequential))*\(|(?:async )?\([^()]*\) => \{$)/;
const ownSelection = /\b(?:include|exclude|dir|testNamePattern|tagsFilter)\b/;

function scriptFor(file: string): SuiteScript | undefined {
	const tier = testTier(file);
	return tier === null ? undefined : tierScripts[tier];
}

/** Each clause stands once in the step's text, and all of them together leave none of it out. */
function clauseProblems(
	{ proved, open, postponed = [] }: StepSuites,
	texts: readonly string[],
): string[] {
	const problems: string[] = [];
	// No text holds a line break, so no clause can reach from one into the next.
	const whole = texts.join("\n");
	let left = whole;
	for (const clause of [...[...proved, ...open].map((entry) => entry.clause), ...postponed]) {
		const found = whole.split(clause).length - 1;
		if (found === 0) problems.push(`the runbook doesn't say "${clause}"`);
		else if (found > 1) problems.push(`the runbook says "${clause}" more than once`);
		else if (!left.includes(clause))
			problems.push(`"${clause}" stands in two lists or overlaps another clause`);
		else left = left.replace(clause, "\n");
	}
	for (const piece of left.split("\n"))
		if (/\w/.test(piece.replace(/\b(?:and|then)\b/gi, "")))
			problems.push(`no list has "${piece.replace(/^\W+|\W+$/g, "")}"`);
	for (const clause of postponed)
		if (!/\bpostponed$/.test(clause)) problems.push(`the runbook doesn't postpone "${clause}"`);
	return problems;
}

function suiteProblems(file: string, titles: readonly string[], source: SuiteSource): string[] {
	if (!suiteFile.test(file) || reservedWord.test(file))
		return ["isn't a test file that counts here"];
	const owner = source.packages.find(({ folder }) => folder && file.startsWith(`${folder}/`));
	if (!owner) return ["belongs to no workspace package"];
	const script = scriptFor(file);
	if (!script || !/^vitest run(?: |$)/.test(owner.scripts[script] ?? ""))
		return ["isn't run by its package's test or test:heavy script"];
	if (ownSelection.test(source.text(`${owner.folder}/vitest.config.ts`) ?? ""))
		return ["may be left out by its package's own Vitest config"];
	const text = source.text(file);
	if (text === undefined) return ["isn't a tracked file"];
	if (switchedOff.test(text)) return ["has a test or suite that can be switched off"];
	if (taggedTargets(text).length < targets.length)
		return ["has a test or suite with a tag that leaves out a target"];
	if (returnsEarly.test(text)) return ["has a test that returns early on some targets"];
	if (titles.length === 0) return ["is named without a test"];
	return titles.flatMap((title) => {
		const [test, ...others] = findTests(text, { file, title, command: script });
		if (!test) return [`runs no test "${title}"`];
		if (others.length > 0) return [`has more than one test "${title}"`];
		return test.blocks.every((line) => plainSuite.test(line))
			? []
			: [`has "${title}" in a block that isn't a plain suite`];
	});
}

/** Holds the steps' suites against the runbook and the committed tests: one line per problem. */
export function checkRunbookSuites(suites: readonly StepSuites[], source: SuiteSource): string[] {
	const retained = runbookSteps.filter(({ kind }) => kind === "retained").map(({ step }) => step);
	const complete = suites.map(({ step }) => step).join() === retained.join();
	return [
		...(complete ? [] : [`the steps must be ${retained.join(", ")}, once each and in this order`]),
		...suites.flatMap((entry) => {
			const { step, proved, open } = entry;
			return [
				...clauseProblems(entry, source.procedures.get(step) ?? []),
				...proved.flatMap(({ clause, tests }) => {
					const files = Object.entries(tests);
					if (files.length === 0) return [`"${clause}" names no suite`];
					return files.flatMap(([file, titles]) =>
						suiteProblems(file, titles, source).map((rule) => `${file} ${rule}`),
					);
				}),
				...open
					.filter(({ item }) => !backlogItem.test(item))
					.map(({ clause }) => `"${clause}" names no backlog item`),
			].map((problem) => `step ${step}: ${problem}`);
		}),
	];
}
