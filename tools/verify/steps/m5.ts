import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Clause, clauses, type Proof } from "../lib/m5-clauses.ts";
import type { Step, StepContext } from "../lib/registry.ts";
import {
	runSuite,
	type Suite,
	type SuiteRun,
	type SuiteTest,
	slashed,
} from "../lib/suite-report.ts";

const label = "verify:m5";
const roadmap = "docs/roadmap/m5.md";

// C, H and F are the roadmap's names. The others are the heavy suites of Gmail, and of the proofs.
export const suites: readonly Suite[] = Object.freeze([
	{ id: "C", folder: "plugins/channel-gmail" },
	{ id: "H", folder: "apps/hub" },
	{ id: "F", folder: "packages/fakes" },
	{
		id: "gmail-credential-storage",
		folder: "apps/hub",
		file: "test/channels-gmail/credentials/default-native-storage.heavy.test.ts",
	},
	{
		id: "gmail-plugin-channel",
		folder: "apps/hub",
		file: "test/channels-gmail/plugin-channel.heavy.test.ts",
	},
	{
		id: "gmail-receipt-backup",
		folder: "apps/hub",
		file: "test/recovery/gmail-receipt-backup.heavy.test.ts",
	},
	{
		id: "gmail-connect",
		folder: "apps/hub",
		file: "test/channels-gmail/connection/device-connect.heavy.test.ts",
	},
	{
		id: "gmail-initial-scale",
		folder: "plugins/channel-gmail",
		file: "test/initial-scale.heavy.test.ts",
	},
	{
		id: "gmail-send-runtime",
		folder: "apps/hub",
		file: "test/channels-gmail/send-runtime.heavy.test.ts",
	},
	{
		id: "gmail-purge-canary",
		folder: "apps/hub",
		file: "test/channels-gmail/local-purge-canary.heavy.test.ts",
	},
	{ id: "scheduler", folder: "apps/hub", file: "test/outbox/scheduler.heavy.test.ts" },
]);

interface Row {
	readonly id: string;
	// The cell that lists the backlog items.
	readonly covering: string;
	readonly postponed: boolean;
}

// The rows of every table whose first column holds clauses: the deliverables and acceptance clauses,
// the suites and models, and the threats.
export function roadmapClauses(markdown: string): Row[] {
	const rows: Row[] = [];
	let header: string | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		if (!line.startsWith("|")) {
			header = undefined;
			continue;
		}
		const [first = "", covering = ""] = line
			.split(/(?<!\\)\|/)
			.slice(1)
			.map((cell) => cell.trim());
		if (header === undefined) header = first;
		else if (/\bclause$/i.test(header) && !/^:?-+:?$/.test(first)) {
			const id = /^([A-Z]\d{2}):/.exec(first)?.[1] ?? first;
			rows.push({ id, covering, postponed: /\bpostponed\b/i.test(covering) });
		}
	}
	return rows;
}

const repeated = (ids: readonly string[]): string[] =>
	ids.filter((id, index) => ids.indexOf(id) !== index);

// Where the map and the roadmap disagree, by clause id.
export function mapProblems(markdown: string, map: readonly Clause[]): ReadonlyMap<string, string> {
	const rows = roadmapClauses(markdown);
	const problems = new Map<string, string>();
	for (const { id, postponed } of rows) {
		const state = map.find((clause) => clause.id === id)?.state;
		if (state === undefined) problems.set(id, "the map has no entry for it");
		else if (postponed && state !== "postponed") {
			problems.set(id, `${roadmap} postpones it, so it can't be ${state}`);
		} else if (!postponed && state === "postponed") {
			problems.set(id, `${roadmap} doesn't postpone it`);
		}
	}
	for (const { id } of map) {
		if (!rows.some((row) => row.id === id)) problems.set(id, `${roadmap} has no such clause`);
	}
	for (const id of repeated(rows.map((row) => row.id))) problems.set(id, `twice in ${roadmap}`);
	for (const id of repeated(map.map((clause) => clause.id))) problems.set(id, "twice in the map");
	return problems;
}

// Gmail's heavy and browser suites belong to this gate, so one that it doesn't run fails it.
export function suitesLeftOut(root: string, table: readonly Suite[]): string[] {
	const patterns = [
		"{apps,packages,plugins}/**/*.heavy.test.{ts,tsx}",
		"apps/web/**/*.spec.{ts,tsx}",
	];
	const named = new Set(table.map(({ folder, file = "" }) => `${folder}/${file}`));
	return globSync(patterns, { cwd: root, exclude: ["**/node_modules", "**/target"] })
		.map(slashed)
		.filter((file) => /gmail|google-oauth/i.test(file) && !named.has(file))
		.toSorted();
}

interface Verdict {
	readonly status: Clause["state"] | "failed";
	readonly detail: string;
}

const failed = (detail: string): Verdict => ({ status: "failed", detail });

function proofProblem(root: string, proof: Proof, tests: readonly SuiteTest[]): string[] {
	const { file, title } = proof;
	if (!existsSync(path.join(root, file))) return [`${file} doesn't exist`];
	const ran = tests.filter((test) => test.file === file);
	if (ran.length === 0) return [`no suite ran a test of ${file}`];
	const matching = ran.filter((test) => test.title === title || test.fullName === title);
	if (matching.length === 0) return [`${file} has no test "${title}"`];
	return matching
		.filter(({ status }) => status !== "passed")
		.map(({ status, fullName }) => `${file}: "${fullName}" is ${status}`);
}

function settle(root: string, clause: Clause, tests: readonly SuiteTest[]): Verdict {
	const byHand = "byHand" in clause && clause.byHand ? `by hand: ${clause.byHand}` : "";
	switch (clause.state) {
		case "missing": {
			const gap = `no test (${clause.item}): ${clause.gap}`;
			return { status: "missing", detail: byHand ? `${gap}; then ${byHand}` : gap };
		}
		case "postponed":
			return { status: "postponed", detail: `waits for ${clause.until}` };
		case "proven":
		case "pending": {
			if (clause.state === "proven" && clause.tests.length === 0) {
				return failed("the map names no test");
			}
			const problems = clause.tests.flatMap((proof) => proofProblem(root, proof, tests));
			if (problems.length > 0) return failed([...new Set(problems)].join("; "));
			const names = clause.tests.map(({ file, title }) => `${file} "${title}"`);
			return { status: clause.state, detail: [...names, ...(byHand ? [byHand] : [])].join("; ") };
		}
	}
}

async function run(ctx: StepContext, suite: Suite): Promise<SuiteRun> {
	try {
		return await runSuite(ctx, suite, "m5");
	} catch (error) {
		return { tests: [], problem: error instanceof Error ? error.message : String(error) };
	}
}

function summary({ tests, problem }: SuiteRun): string {
	const routed = tests.filter((test) => test.routed).length;
	const ran = tests.length - routed;
	const skipped = routed === 0 ? "" : `, ${routed} skipped by a requires: tag`;
	return problem ?? `${ran} ${ran === 1 ? "test" : "tests"}${skipped}`;
}

const print = (status: string, id: string, detail: string): void =>
	console.log(`  ${status.padEnd(9)}  ${id}: ${detail}`);

// M5's suites, one at a time, then what they prove of each clause. The step fails when a suite
// fails, skips a test or is empty, when a proof isn't in the run, and while a clause has no test.
// Postponed clauses and those that wait for a person are listed as such and don't fail it, but the
// tests of a clause that waits for a person are checked like any other proof.
export function gateStep(map: readonly Clause[] = clauses, table: readonly Suite[] = suites): Step {
	return {
		name: "m5",
		order: 45,
		profiles: [],
		async run(ctx) {
			const problems = mapProblems(readFileSync(path.join(ctx.root, roadmap), "utf8"), map);
			const reasons = suitesLeftOut(ctx.root, table).map((file) => `no suite runs ${file}`);
			const runs: (SuiteRun & { readonly suite: Suite })[] = [];
			for (const suite of table) {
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
			console.log(`${label}: ${verdicts.size} clauses`);
			for (const [id, { status, detail }] of verdicts) print(status, id, detail);
			const having = (status: Verdict["status"]): string[] =>
				[...verdicts].filter(([, verdict]) => verdict.status === status).map(([id]) => id);
			const states = ["proven", "failed", "missing", "pending", "postponed"] as const;
			console.log(
				`${label}: ${states.map((state) => `${having(state).length} ${state}`).join(", ")}`,
			);

			const broken = runs.filter(({ problem }) => problem !== undefined);
			const failures = [...broken.map(({ suite }) => suite.id), ...having("failed")];
			const untested = having("missing").length;
			if (failures.length > 0) reasons.push(`failed: ${failures.join(", ")}`);
			if (untested > 0) {
				reasons.push(`${untested} ${untested === 1 ? "clause has" : "clauses have"} no test`);
			}
			return reasons.length === 0
				? { status: "passed" }
				: { status: "failed", reason: reasons.join("; ") };
		},
	};
}

export const step: Step = gateStep();
