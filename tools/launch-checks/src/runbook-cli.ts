import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { workspacePackageDirs } from "../../../reserved-tests.ts";
import { readBoundedRegularFile } from "../../release-guard/src/file-records.ts";
import { directory, resolveFile } from "../../release-guard/src/integrity.ts";
import {
	checkRunbookDocument,
	maxReportBytes,
	type PackageScripts,
	type RunbookDocument,
	RunbookReportError,
	type RunbookResult,
	readRunbookReport,
	runbookCoverage,
	runbookFile,
	runbookProcedures,
} from "./runbook.ts";
import { type SuiteSource, unprovedSteps, type WorkspacePackage } from "./runbook-fake.ts";
import { runbookSuites } from "./runbook-suites.ts";

const usage = "usage: launch-runbook <repository-root> [--document-only | --results <file>]";
const packageFiles = ["apps", "packages", "plugins", "tools"].map(
	(folder) => `:(glob)${folder}/*/package.json`,
);

export function git(root: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd: root,
		// A hook exports GIT_DIR and more, which would point git at another repository.
		env: Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
		),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});
}

export function repositoryRoot(argument: string): string {
	const root = directory(path.resolve(argument));
	const top = git(root, "rev-parse", "--show-toplevel").replace(/\r?\n$/, "");
	if (realpathSync.native(top) !== realpathSync.native(root))
		throw new Error("expected the repository root");
	return root;
}

export function sourceText(root: string, file: string): string {
	const name = resolveFile(root, file);
	if (lstatSync(name).size >= 3 * 1024 * 1024) throw new Error("oversized input");
	return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(name));
}

/** The workspace root and the tracked packages below it. */
export function workspacePackages(root: string): WorkspacePackage[] {
	const tracked = git(root, "ls-files", "-z", "--", ...packageFiles).split("\0");
	return ["package.json", ...tracked.filter(Boolean)].map((file) => {
		const { name = file, scripts = {} }: Partial<WorkspacePackage> = JSON.parse(
			sourceText(root, file),
		);
		return file === "package.json"
			? { folder: "", name: "", scripts }
			: { folder: path.posix.dirname(file), name, scripts };
	});
}

export function packageScripts(packages: readonly WorkspacePackage[]): PackageScripts {
	return new Map(packages.map(({ name, scripts }) => [name, new Set(Object.keys(scripts))]));
}

interface Checkout extends RunbookDocument, SuiteSource {
	readonly scripts: PackageScripts;
}

/** The runbook in the working tree with everything that the check of its suites reads. */
export function readCheckout(root: string): Checkout {
	const source = sourceText(root, runbookFile);
	const all = workspacePackages(root);
	const scripts = packageScripts(all);
	const folders = new Set(workspacePackageDirs(root));
	const tracked = new Set(git(root, "ls-files", "-z").split("\0"));
	return {
		...checkRunbookDocument(source, scripts),
		procedures: runbookProcedures(source),
		packages: all.filter(({ folder }) => folders.has(folder)),
		scripts,
		text: (file) => (tracked.has(file) ? sourceText(root, file) : undefined),
	};
}

// The files that a report is held against are read from the working tree, so it can only name HEAD
// while the two agree.
export function checkedOutCommit(root: string): string {
	if (git(root, "--no-optional-locks", "status", "--porcelain", "--untracked-files=no"))
		throw new RunbookReportError("tracked files differ from the checked-out commit");
	return git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
}

export function reportBytes(file: string, maximum: number = maxReportBytes): Buffer {
	try {
		// pnpm starts this script in its package and names the caller's folder in INIT_CWD.
		const name = path.resolve(process.env.INIT_CWD ?? "", file);
		const found = resolveFile(path.dirname(name), path.basename(name));
		// Links are refused by now, so this settles only letter case and Windows short names.
		return readBoundedRegularFile(realpathSync.native(found), {
			minimum: 1,
			maximum,
		});
	} catch (error) {
		throw new RunbookReportError(
			(error as NodeJS.ErrnoException).code === "ENOENT"
				? "the file does not exist"
				: `the file must be a regular, unlinked file of 1 to ${maximum} bytes`,
		);
	}
}

function check(argument: string, mode?: string, file?: string): number {
	const root = repositoryRoot(argument);
	const scripts = packageScripts(workspacePackages(root));
	const { problems, commands } = checkRunbookDocument(sourceText(root, runbookFile), scripts);
	for (const { rule, line, step } of problems)
		console.error(
			`${runbookFile}${line ? `:${line}` : ""}: ${step ? `step ${step}: ` : ""}${rule}`,
		);
	let fakeWalkthrough = file === undefined ? "not walked" : "not checked";
	if (problems.length > 0 || mode === "--document-only") {
		const documentProblems = problems.length;
		console.log(
			JSON.stringify({ documentProblems, fakeWalkthrough, installedCandidateChecks: "required" }),
		);
		return documentProblems > 0 ? 1 : 0;
	}
	let commit: string | undefined;
	let results: readonly RunbookResult[] = [];
	if (file !== undefined) {
		commit = checkedOutCommit(root);
		const unproved = unprovedSteps(runbookSuites);
		results = readRunbookReport(reportBytes(file), { commit, commands, scripts, unproved });
	}
	const { open, ...coverage } = runbookCoverage(results);
	if (file !== undefined) fakeWalkthrough = open.length > 0 ? "incomplete" : "complete";
	for (const { step, rule, targets } of open)
		console.error(`step ${step}: ${rule} (${targets.join(", ")})`);
	console.log(JSON.stringify({ commit, documentProblems: 0, fakeWalkthrough, ...coverage }));
	return open.length > 0 ? 1 : 0;
}

/** The arguments without pnpm's own "--", which it passes on behind the package script's root. */
export function callerArguments(argv: readonly string[]): readonly string[] {
	const separator = argv.indexOf("--");
	return separator === 0 || separator === 1 ? argv.toSpliced(separator, 1) : argv;
}

export function main(argv: readonly string[]): number {
	const args = callerArguments(argv);
	const [root, mode, file, ...rest] = args;
	if (args.length <= 2 && ["--help", "-h"].includes(args.at(-1) ?? "")) {
		console.log(usage);
		return 0;
	}
	const option =
		mode === undefined ||
		(mode === "--document-only" && file === undefined) ||
		(mode === "--results" && file && !file.startsWith("-"));
	if (!root || root.startsWith("-") || !option || rest.length > 0) {
		console.error(usage);
		return 2;
	}
	try {
		return check(root, mode, file);
	} catch (error) {
		console.error(
			error instanceof RunbookReportError
				? `runbook results: ${error.message}`
				: "runbook: missing, linked, unreadable or invalid input",
		);
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
