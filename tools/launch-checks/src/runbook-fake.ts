import { reservedWord, type TestTier, testTier } from "../../../reserved-tests.ts";
import type { CountsReport } from "../../../vitest.shared.ts";
import { fakeCommand, type Outcome, runbookSteps, targets } from "./runbook.ts";
import { ownerItem, type StepSuites } from "./runbook-suites.ts";
import { findTests, taggedTargets } from "./threats.ts";

/** A package of the workspace; the root's folder and name are "". */
export interface WorkspacePackage {
	readonly folder: string;
	readonly name: string;
	readonly scripts: Readonly<Record<string, string>>;
}

/** What one checkout says about the steps and their suites. */
export interface SuiteSource {
	/** The runbook's text of each retained step, and the commands that its matrix names. */
	readonly procedures: ReadonlyMap<number, readonly string[]>;
	readonly commands: ReadonlyMap<number, readonly string[]>;
	readonly packages: readonly WorkspacePackage[];
	/** A tracked file's text, or undefined when the checkout tracks no such file. */
	text(file: string): string | undefined;
}

export type SuiteScript = "test" | "test:heavy";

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
/** Shares the hub's unit tests between two CI jobs. Without it a run leaves none of them out. */
export const hubMailTests = "DRAFTYAK_HUB_MAIL_TESTS";
const ownSelection = new RegExp(
	String.raw`\b(?:include|exclude|dir|testNamePattern|tagsFilter|${hubMailTests})\b`,
);
// The only lines that may choose tests, word for word and in the hub's config alone. They do nothing
// without their variable, and the runner gives it to no suite. Any other line could leave a named
// suite out, even on another target than the one where the suites run.
const hubMailLines: readonly string[] = [
	`// share the unit tests: with ${hubMailTests} at false one leaves these out, and at only the`,
	'const mail = "test/{outbox,sync}/**";',
	`\tconst mailTests = env.mode === "test" ? process.env.${hubMailTests} : undefined;`,
	"\t// The same folders, written out: the reserved gate takes no name for an include.",
	'\tif (mailTests === "only") config.test.include = ["test/{outbox,sync}/**/*.test.{ts,tsx}"];',
	'\tif (mailTests === "false") config.test.exclude = [...(config.test.exclude ?? []), mail];',
];

function scriptFor(file: string): SuiteScript | undefined {
	const tier = testTier(file);
	return tier === null ? undefined : tierScripts[tier];
}

/** Whether a package's own Vitest config may leave one of its tests out. */
function choosesTests(folder: string, config: string): boolean {
	const lines = config.split("\n");
	const known = folder === "apps/hub" && hubMailLines.every((line) => lines.includes(line));
	return lines.some((line) => ownSelection.test(line) && !(known && hubMailLines.includes(line)));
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
	if (choosesTests(owner.folder, source.text(`${owner.folder}/vitest.config.ts`) ?? ""))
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
			const named = source.commands.get(step)?.includes(fakeCommand) === true;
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
				...(named === proved.length > 0
					? []
					: ["the matrix must name runbook:fake exactly while the step has suites"]),
			].map((problem) => `step ${step}: ${problem}`);
		}),
	];
}

/** Retained steps with a clause that no suite proves. */
export function unprovedSteps(suites: readonly StepSuites[]): ReadonlySet<number> {
	return new Set(
		runbookSteps
			.filter(({ step, kind }) => {
				const open = suites.find((entry) => entry.step === step)?.open;
				return kind === "retained" && open?.length !== 0;
			})
			.map(({ step }) => step),
	);
}

/** Test files that one package script runs together. */
export interface SuiteRun {
	readonly owner: WorkspacePackage;
	readonly script: SuiteScript;
	readonly files: readonly string[];
}

export function suiteRuns(
	{ proved }: StepSuites,
	packages: readonly WorkspacePackage[],
): SuiteRun[] {
	const files = [...new Set(proved.flatMap(({ tests }) => Object.keys(tests)))].sort();
	return packages.flatMap((owner) =>
		(["test", "test:heavy"] as const)
			.map((script) => ({
				owner,
				script,
				files: files.filter(
					(file) =>
						owner.folder && file.startsWith(`${owner.folder}/`) && scriptFor(file) === script,
				),
			}))
			.filter((run) => run.files.length > 0),
	);
}

/** Why a run is no pass. A failure is a result; a refused run leaves the step without one. */
export interface RunFault {
	readonly kind: "failed" | "refused";
	readonly reason: string;
}

export interface RunEnd {
	/** Null when a signal ended the process. */
	readonly code: number | null;
	readonly timedOut: boolean;
}

/** Holds one run against the test counts that Vitest wrote; an exit code alone proves nothing. */
export function runFaults(
	{ owner, script, files }: SuiteRun,
	{ code, timedOut }: RunEnd,
	reports: readonly CountsReport[],
): RunFault[] {
	const failed = (what: string): RunFault[] => [
		{ kind: "failed", reason: `${owner.name} ${script} ${what}` },
	];
	if (timedOut) return failed("ran past its time limit");
	const ending = code === null ? "was killed" : `ended with exit code ${code}`;
	const [counts, ...others] = reports.filter(
		({ version, root, tier }) =>
			version === 1 && root === owner.folder && tierScripts[tier] === script,
	);
	if (!counts || others.length > 0)
		return code === 0
			? [{ kind: "refused", reason: `${owner.name} ${script} didn't report one test run` }]
			: failed(ending);
	// A setup hook that breaks inside a suite only skips its tests: the file's state alone tells.
	const broken = counts.files.filter(
		({ state, failed, errors }) => state === "failed" || failed + errors > 0,
	);
	if (broken.length > 0) return failed(`failed in ${broken.map(({ file }) => file).join(", ")}`);
	if (counts.reason === "interrupted") return failed("was interrupted");
	if (counts.unhandledErrors > 0) return failed("had an error outside its tests");
	const refused = files.flatMap((file): RunFault[] => {
		const found = counts.files.find((entry) => entry.file === file);
		if (!found?.passed) return [{ kind: "refused", reason: `${file} ran no test` }];
		return found.skipped + found.todo > 0
			? [{ kind: "refused", reason: `${file} skipped a test` }]
			: [];
	});
	if (refused.length > 0 || (code === 0 && counts.reason === "passed")) return refused;
	return failed(code === 0 ? "reported a failure" : ending);
}

export interface StepVerdict {
	readonly step: number;
	/** The outcome for the report. A step without one gets no row there. */
	readonly outcome: Outcome | undefined;
	/** Why the step isn't walked: empty only for a fake pass. */
	readonly reasons: readonly string[];
}

export function stepVerdict(
	{ step, proved, open }: StepSuites,
	faults: readonly RunFault[],
	leftOut: readonly SuiteRun[],
): StepVerdict {
	const failed = faults.some(({ kind }) => kind === "failed");
	const partly =
		faults.length + leftOut.length > 0 ||
		proved.length === 0 ||
		open.some(({ item }) => item !== ownerItem);
	const passed = open.length > 0 ? "real-machine-pending" : "fake-passed";
	return {
		step,
		outcome: failed ? "fake-failed" : partly ? undefined : passed,
		reasons: [
			...faults.map(({ reason }) => reason),
			...leftOut.flatMap(({ files }) => files.map((file) => `${file} needs --slow`)),
			...(proved.length > 0 ? [] : ["no suite proves any of it yet"]),
			...[...Map.groupBy(open, ({ item }) => item)].map(
				([item, { length }]) => `${length} clause${length === 1 ? " waits" : "s wait"} for ${item}`,
			),
		],
	};
}
