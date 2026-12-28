import {
	checkPrivacyDocument,
	maxCaptureBytes,
	type PrivacyCapture,
	type PrivacyProblem,
	privacyEvidence,
	privacyFile,
	privacyTableFile,
	privacyTriggers,
	readPrivacyCaptures,
	reconcilePrivacy,
} from "./privacy.ts";
import { RunbookReportError as ReportError } from "./runbook.ts";
import { checkedOutCommit, reportBytes, repositoryRoot, sourceText } from "./runbook-cli.ts";

const usage = `usage: launch-privacy <repository-root> [--document-only | --captures <file>]
A pass is ${privacyEvidence}.`;

function print(problems: readonly PrivacyProblem[]): void {
	for (const { at, trigger, rule } of problems)
		console.error([at, trigger, rule].filter(Boolean).join(": "));
}

function check(argument: string, mode?: string, file?: string): number {
	const root = repositoryRoot(argument);
	const table = sourceText(root, privacyTableFile);
	const policy = sourceText(root, privacyFile);
	const { problems, openDestinations } = checkPrivacyDocument(table, policy);
	print(problems);
	const documentProblems = problems.length;
	if (documentProblems > 0 || mode === "--document-only") {
		console.log(
			JSON.stringify({
				documentProblems,
				openDestinations,
				captures: "not checked",
				evidence: privacyEvidence,
			}),
		);
		return documentProblems > 0 ? 1 : 0;
	}
	let commit: string | undefined;
	let captures: readonly PrivacyCapture[] = [];
	if (file !== undefined) {
		const bytes = reportBytes(file, maxCaptureBytes);
		commit = checkedOutCommit(root);
		captures = readPrivacyCaptures(bytes, commit);
	}
	const found = reconcilePrivacy(table, policy, captures);
	print(found.problems);
	console.log(
		JSON.stringify({
			commit,
			documentProblems,
			openDestinations,
			captures: found.problems.length > 0 ? "incomplete" : "complete",
			reconciledTriggers: found.reconciledTriggers,
			triggers: privacyTriggers.length,
			evidence: privacyEvidence,
		}),
	);
	return found.problems.length > 0 ? 1 : 0;
}

export function main(argv: readonly string[]): number {
	// pnpm passes its own "--" on, behind the root that the package script names.
	const separator = argv.indexOf("--");
	const args = separator === 0 || separator === 1 ? argv.toSpliced(separator, 1) : argv;
	const [root, mode, file, ...rest] = args;
	if (args.length <= 2 && ["--help", "-h"].includes(args.at(-1) ?? "")) {
		console.log(usage);
		return 0;
	}
	const option =
		mode === undefined ||
		(mode === "--document-only" && file === undefined) ||
		(mode === "--captures" && file && !file.startsWith("-"));
	if (!root || root.startsWith("-") || !option || rest.length > 0) {
		console.error(usage);
		return 2;
	}
	try {
		return check(root, mode, file);
	} catch (error) {
		const reason =
			error instanceof ReportError
				? `captures: ${error.message}`
				: "missing, linked, unreadable or invalid input";
		console.error(`privacy (${privacyEvidence}): ${reason}`);
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
