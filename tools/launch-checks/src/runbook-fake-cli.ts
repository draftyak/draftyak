import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { repoPath, windowsChildEnv, withoutReservedTests } from "../../../reserved-tests.ts";
import type { CountsReport } from "../../../vitest.shared.ts";
import type { Invocation } from "../../verify/lib/spawn.ts";
import { resolvePnpm } from "../../verify/lib/tools.ts";
import { fakeCommand, readRunbookReport, runbookFile, targets } from "./runbook.ts";
import { callerArguments, git, readCheckout, repositoryRoot } from "./runbook-cli.ts";
import {
	checkRunbookSuites,
	hubMailTests,
	type RunEnd,
	type RunFault,
	runFaults,
	type SuiteRun,
	type SuiteScript,
	stepVerdict,
	suiteRuns,
	unprovedSteps,
} from "./runbook-fake.ts";
import { runbookSuites, type StepSuites } from "./runbook-suites.ts";

const usage =
	"usage: launch-runbook-fake <repository-root> --report <file> [--step <number>] [--slow]";
const minute = 60_000;
const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** A refusal with a fixed text; nothing was reported. */
class RunbookRunError extends Error {
	override name = "RunbookRunError";
}

export interface RunSettings {
	readonly suites: readonly StepSuites[];
	readonly pnpm: Invocation;
	/** How long one package's suites of a step may take, in milliseconds. */
	readonly limits: Readonly<Record<SuiteScript, number>>;
}

/** The suites run from the working tree, so nothing in it may differ from the commit. */
function cleanCommit(root: string): string {
	if (git(root, "--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"))
		throw new RunbookRunError("the checkout has changes or new files that aren't committed");
	return git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
}

/** The length of HEAD's log: it tells that a commit was left and checked out again. */
function headMoves(root: string): string {
	return git(root, "rev-list", "--walk-reflogs", "--count", "HEAD");
}

/** A new file outside the checkout, so that a report is neither replaced nor committed. */
function newReport(root: string, name: string): string {
	// pnpm starts this script in its package and names the caller's folder in INIT_CWD.
	const file = path.resolve(process.env.INIT_CWD ?? "", name);
	if (repoPath(path.dirname(file), root) !== null)
		throw new RunbookRunError("the report belongs outside the checkout");
	if (existsSync(file)) throw new RunbookRunError("the report's file exists already");
	return path.join(realpathSync.native(path.dirname(file)), path.basename(file));
}

/** Ends a run with every process it started. */
function endTree(child: ChildProcess): void {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		const taskkill = path.win32.join(
			process.env.SystemRoot ?? "C:\\Windows",
			"System32",
			"taskkill.exe",
		);
		spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
			stdio: "ignore",
			timeout: 10_000,
			windowsHide: true,
		});
		child.kill();
		return;
	}
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// The group has just ended by itself.
	}
}

/** Starts a command without a shell and waits for its end, which the time limit can force. */
async function runLimited(
	{ command, args }: Invocation,
	cwd: string,
	env: NodeJS.ProcessEnv,
	limit: number,
): Promise<RunEnd> {
	const child = spawn(command, args, {
		cwd,
		env,
		shell: false,
		windowsHide: true,
		// Standard output is for the summary alone.
		stdio: ["ignore", 2, 2],
		// On POSIX the run gets a process group of its own, which can be ended as one.
		detached: process.platform !== "win32",
	});
	let timedOut = false;
	let stopped = false;
	const timer = setTimeout(() => {
		timedOut = true;
		endTree(child);
	}, limit);
	const stop = (): void => {
		stopped = true;
		endTree(child);
	};
	for (const signal of signals) process.on(signal, stop);
	try {
		const [code]: (number | null)[] = await once(child, "close");
		if (stopped) throw new RunbookRunError("stopped before the end");
		return { code: code ?? null, timedOut };
	} finally {
		clearTimeout(timer);
		for (const signal of signals) process.off(signal, stop);
	}
}

/** The caller's environment, without what could leave a suite out or run a reserved one. */
function suiteEnv(counts: string): NodeJS.ProcessEnv {
	// Windows takes every spelling of a name in capitals and small letters for the same one.
	const kept = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== hubMailTests);
	return windowsChildEnv({
		...Object.fromEntries(kept),
		...withoutReservedTests(process.env),
		DRAFTYAK_STRICT_SKIPS: "1",
		DRAFTYAK_TEST_COUNTS_DIR: counts,
	});
}

/** Runs suites through their package's own script and holds the result against their counts. */
async function runSuites(root: string, run: SuiteRun, settings: RunSettings): Promise<RunFault[]> {
	const { owner, script, files } = run;
	const { command, args } = settings.pnpm;
	const inPackage = files.map((file) => file.slice(owner.folder.length + 1));
	const counts = mkdtempSync(path.join(tmpdir(), "draftyak-runbook-fake-"));
	try {
		const end = await runLimited(
			{
				command,
				args: [...args, "--filter", owner.name, "--fail-if-no-match", "run", script, ...inPackage],
			},
			root,
			suiteEnv(counts),
			settings.limits[script],
		);
		const reports = readdirSync(counts).map(
			(name): CountsReport => JSON.parse(readFileSync(path.join(counts, name), "utf8")),
		);
		return runFaults(run, end, reports);
	} finally {
		rmSync(counts, { recursive: true, force: true, maxRetries: 5 });
	}
}

interface Options {
	readonly report: string;
	readonly step: number | undefined;
	readonly slow: boolean;
}

async function walk(argument: string, options: Options, settings: RunSettings): Promise<number> {
	if (process.env.DRAFTYAK_ENV_LIVE !== undefined)
		throw new RunbookRunError("unset DRAFTYAK_ENV_LIVE first: no suite here may use an account");
	const platform = targets.find((name) => name === `${process.platform}-${process.arch}`);
	if (!platform) throw new RunbookRunError("this system isn't a release target");
	const root = repositoryRoot(argument);
	const report = newReport(root, options.report);
	const commit = cleanCommit(root);
	const moves = headMoves(root);
	const source = readCheckout(root);
	const problems = [
		...source.problems.map(({ rule }) => `${runbookFile}: ${rule}`),
		...checkRunbookSuites(settings.suites, source),
	];
	for (const problem of problems) console.error(problem);
	if (problems.length > 0) throw new RunbookRunError("the runbook and its suites disagree");
	const chosen = settings.suites.filter(({ step }) => (options.step ?? step) === step);
	if (chosen.length === 0) throw new RunbookRunError("only a retained step can be walked");

	const verdicts = [];
	for (const entry of chosen) {
		const runs = suiteRuns(entry, source.packages);
		const leftOut = runs.filter(({ script }) => script === "test:heavy" && !options.slow);
		const faults: RunFault[] = [];
		for (const run of runs.filter((other) => !leftOut.includes(other))) {
			console.error(`step ${entry.step}: runs ${run.files.join(", ")}`);
			faults.push(...(await runSuites(root, run, settings)));
			if (cleanCommit(root) !== commit || headMoves(root) !== moves)
				throw new RunbookRunError("another commit was checked out during the run");
		}
		verdicts.push(stepVerdict(entry, faults, leftOut));
	}

	const results = verdicts.flatMap(({ step, outcome }) =>
		outcome ? [{ step, target: platform, platform, command: fakeCommand, outcome }] : [],
	);
	const bytes = Buffer.from(`${JSON.stringify({ version: 1, commit, results }, null, "\t")}\n`);
	const { commands, scripts } = source;
	readRunbookReport(bytes, { commit, commands, scripts, unproved: unprovedSteps(settings.suites) });
	writeFileSync(report, bytes, { flag: "wx" });
	for (const { step, reasons } of verdicts)
		for (const reason of reasons) console.error(`step ${step}: ${reason}`);
	const walked = results.filter(({ outcome }) => outcome === "fake-passed").map(({ step }) => step);
	const notWalked = chosen.map(({ step }) => step).filter((step) => !walked.includes(step));
	console.log(
		JSON.stringify({ commit, platform, walked, notWalked, installedCandidateChecks: "required" }),
	);
	return notWalked.length > 0 ? 1 : 0;
}

function readOptions(args: readonly string[]): { root: string; options: Options } | undefined {
	try {
		const { values, positionals } = parseArgs({
			args: [...args],
			allowPositionals: true,
			options: {
				report: { type: "string" },
				step: { type: "string" },
				slow: { type: "boolean", default: false },
			},
		});
		const [root, ...rest] = positionals;
		const { report, step, slow } = values;
		if (!root || rest.length > 0 || !report || (step !== undefined && !/^\d+$/.test(step)))
			return undefined;
		return { root, options: { report, step: step === undefined ? step : Number(step), slow } };
	} catch {
		return undefined;
	}
}

export async function main(
	argv: readonly string[],
	settings: Partial<RunSettings> = {},
): Promise<number> {
	const args = callerArguments(argv);
	if (args.length <= 2 && ["--help", "-h"].includes(args.at(-1) ?? "")) {
		console.log(usage);
		return 0;
	}
	const given = readOptions(args);
	if (!given) {
		console.error(usage);
		return 2;
	}
	try {
		return await walk(given.root, given.options, {
			suites: runbookSuites,
			pnpm: settings.pnpm ?? resolvePnpm(),
			limits: { test: 15 * minute, "test:heavy": 45 * minute },
			...settings,
		});
	} catch (error) {
		console.error(
			error instanceof RunbookRunError
				? `runbook:fake: ${error.message}; there is no report`
				: "runbook:fake: missing, linked, unreadable or invalid input; there is no report",
		);
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
