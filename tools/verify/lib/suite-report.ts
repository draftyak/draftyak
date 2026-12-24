import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { StepContext } from "./registry.ts";

// A package's unit tier or, with a file, that one file of its heavy tier.
export interface Suite {
	readonly id: string;
	readonly folder: string;
	readonly file?: string;
}

export interface SuiteTest {
	// From the repository's root, with forward slashes.
	readonly file: string;
	readonly title: string;
	readonly fullName: string;
	readonly status: string;
	// Skipped by a requires: tag: this machine lacks what the tag names (vitest.shared.ts).
	readonly routed: boolean;
}

export interface SuiteRun {
	readonly tests: readonly SuiteTest[];
	// Why the suite didn't pass, if it didn't.
	readonly problem?: string;
}

interface Report {
	readonly testResults: readonly {
		readonly name: string;
		readonly assertionResults: readonly {
			readonly title: string;
			readonly fullName: string;
			readonly status: string;
			readonly tags?: readonly string[];
		}[];
	}[];
}

export const slashed = (file: string): string => file.replaceAll("\\", "/");

// Exit code 0 isn't enough: Turbo passes a package without the script, Vitest passes skipped tests,
// and only the heavy tier of some packages reads DRAFTYAK_STRICT_SKIPS. So the suite's own report
// must show that its files ran and that every test passed. --force: Turbo would replay a unit run
// from its cache, which writes no report. --only: the gate's build step has built the packages.
export async function runSuite(ctx: StepContext, suite: Suite, gate: string): Promise<SuiteRun> {
	const { folder, file } = suite;
	const failed = (problem: string): SuiteRun => ({ tests: [], problem });
	const script = file === undefined ? "test" : "test:heavy";
	const manifest = readFileSync(path.join(ctx.root, folder, "package.json"), "utf8");
	const { scripts } = JSON.parse(manifest) as { scripts?: Readonly<Record<string, string>> };
	if (!scripts?.[script]) return failed(`${folder} has no ${script} script`);

	// Vitest resolves this against the package folder. .cache/ is git-ignored.
	const reportFile = `.cache/verify-${gate}.json`;
	const report = path.join(ctx.root, folder, reportFile);
	rmSync(report, { force: true });
	const args = [
		"run",
		script,
		`--filter=./${folder}`,
		"--only",
		"--force",
		"--",
		...(file === undefined ? [] : [file]),
		"--reporter=default",
		"--reporter=json",
		`--outputFile=${reportFile}`,
	];
	const code = await ctx.turbo(args, { env: { DRAFTYAK_STRICT_SKIPS: "1" } });
	if (!existsSync(report)) return failed(`no test report (exit code ${code})`);
	const { testResults } = JSON.parse(readFileSync(report, "utf8")) as Report;
	rmSync(report);

	const files = testResults.map(({ name, assertionResults }) => {
		const full = slashed(name);
		const at = full.lastIndexOf(`/${folder}/`);
		return { file: at < 0 ? full : full.slice(at + 1), results: assertionResults };
	});
	const tests = files.flatMap(({ file, results }) =>
		results.map(({ title, fullName, status, tags = [] }) => ({
			file,
			title,
			fullName,
			status,
			routed: status === "skipped" && tags.some((tag) => tag.startsWith("requires:")),
		})),
	);
	const covered = files.map((entry) => entry.file);
	if (covered.length === 0) return failed("the run covered no file");
	if (file !== undefined && covered.join() !== `${folder}/${file}`) {
		return { tests, problem: `the run covered ${covered.join(", ")}` };
	}
	const empty = files.filter(({ results }) => results.length === 0).map((entry) => entry.file);
	if (empty.length > 0) return { tests, problem: `no tests in ${empty.join(", ")}` };
	const missed = tests.filter(({ status, routed }) => status !== "passed" && !routed);
	for (const { status, file, fullName } of missed) {
		console.log(`verify:${gate}: ${status}: ${file}: ${fullName}`);
	}
	if (missed.length > 0) {
		const problem = `${missed.length} of ${tests.length} tests failed or were skipped`;
		return { tests, problem };
	}
	if (tests.every(({ routed }) => routed)) return { tests, problem: "a tag skipped every test" };
	return code === 0 ? { tests } : { tests, problem: `exit code ${code}` };
}
