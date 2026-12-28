import { existsSync, globSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { reservedWord, testTier, tierFiles } from "../../../reserved-tests.ts";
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
	// What the test's requires: tags name (vitest.shared.ts).
	readonly requires: readonly string[];
	// Skipped by such a tag: this machine lacks what one of them names.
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

// The package's fast test files, without the reserved ones, which every such run leaves out.
const fastFiles = (root: string, folder: string): string[] =>
	globSync(`${folder}/${tierFiles.unit}`, { cwd: root, exclude: ["**/node_modules"] })
		.map(slashed)
		.filter((file) => testTier(file) === "unit" && !reservedWord.test(file))
		.toSorted();

// Exit code 0 isn't enough: Vitest passes skipped tests and a heavy run without files, and only the
// heavy tier of some packages reads DRAFTYAK_STRICT_SKIPS. So the suite's own report must show that
// all its files ran and that every test passed, except those that `maySkip` lets go. The words of
// the package's script go to Vitest directly: ctx.turbo takes no arguments for a script, so it can
// neither pick a file nor ask for a report. The gate's build step has built the packages.
export async function runSuite(
	ctx: StepContext,
	suite: Suite,
	gate: string,
	maySkip: (test: SuiteTest) => boolean = (test) => test.routed,
): Promise<SuiteRun> {
	const { folder, file } = suite;
	const failed = (problem: string): SuiteRun => ({ tests: [], problem });
	const script = file === undefined ? "test" : "test:heavy";
	const cwd = path.join(ctx.root, folder);
	const manifest = readFileSync(path.join(cwd, "package.json"), "utf8");
	const { scripts } = JSON.parse(manifest) as { scripts?: Readonly<Record<string, string>> };
	const [tool, ...words] = scripts?.[script]?.split(" ") ?? [];
	if (tool === undefined) return failed(`${folder} has no ${script} script`);
	if (tool !== "vitest") return failed(`the ${script} script of ${folder} doesn't start vitest`);

	// Vitest resolves this against the package folder. .cache/ is git-ignored.
	const reportFile = `.cache/verify-${gate}.json`;
	const report = path.join(cwd, reportFile);
	rmSync(report, { force: true });
	const args = [
		path.join(ctx.root, "node_modules", "vitest", "vitest.mjs"),
		...words,
		...(file === undefined ? [] : [file]),
		"--reporter=default",
		"--reporter=json",
		`--outputFile=${reportFile}`,
	];
	const code = await ctx.node(args, { cwd, env: { DRAFTYAK_STRICT_SKIPS: "1" } });
	if (!existsSync(report)) return failed(`no test report (exit code ${code})`);
	const { testResults } = JSON.parse(readFileSync(report, "utf8")) as Report;
	rmSync(report);

	const files = testResults.map(({ name, assertionResults }) => {
		const full = slashed(name);
		const at = full.lastIndexOf(`/${folder}/`);
		return { file: at < 0 ? full : full.slice(at + 1), results: assertionResults };
	});
	const tests = files.flatMap(({ file, results }) =>
		results.map(({ title, fullName, status, tags = [] }): SuiteTest => {
			const requires = tags.flatMap((tag) => /^requires:(.+)$/.exec(tag)?.[1] ?? []);
			const routed = status === "skipped" && requires.length > 0;
			return { file, title, fullName, status, requires, routed };
		}),
	);
	const covered = files.map((entry) => entry.file);
	if (covered.length === 0) return failed("the run covered no file");
	if (file !== undefined && covered.join() !== `${folder}/${file}`) {
		return { tests, problem: `the run covered ${covered.join(", ")}` };
	}
	if (file === undefined) {
		const [left, ...more] = fastFiles(ctx.root, folder).filter((own) => !covered.includes(own));
		if (left !== undefined) {
			const others = more.length === 0 ? "" : ` and ${more.length} more`;
			return { tests, problem: `the run left out ${left}${others}` };
		}
	}
	const empty = files.filter(({ results }) => results.length === 0).map((entry) => entry.file);
	if (empty.length > 0) return { tests, problem: `no tests in ${empty.join(", ")}` };
	const missed = tests.filter((test) => test.status !== "passed" && !maySkip(test));
	for (const { status, file, fullName } of missed) {
		console.log(`verify:${gate}: ${status}: ${file}: ${fullName}`);
	}
	if (missed.length > 0) {
		const problem = `${missed.length} of ${tests.length} tests failed or were skipped`;
		return { tests, problem };
	}
	if (tests.every(({ status }) => status !== "passed")) {
		return { tests, problem: "a tag skipped every test" };
	}
	return code === 0 ? { tests } : { tests, problem: `exit code ${code}` };
}
