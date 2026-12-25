import { git, repositoryRoot, sourceText } from "./runbook-cli.ts";
import { checkThreatLedger, type EvidenceRepository, resolveThreatEvidence } from "./threats.ts";

const ledgerFile = "docs/threat-model.md";
const usage = "usage: launch-threats <repository-root> [--structure-only]";

/** The commit that is checked out; the working tree has no say in what a test file holds. */
export function checkedOut(root: string): EvidenceRepository {
	const head = git(root, "rev-parse", "--verify", "HEAD^{commit}").trim();
	const holds = (...args: string[]): boolean => {
		try {
			git(root, ...args);
			return true;
		} catch {
			// Git says no, or this clone does not have the commit.
			return false;
		}
	};
	return {
		text(file) {
			const entry = git(root, "ls-tree", "--full-tree", "-z", head, "--", file);
			const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
			return blob === undefined ? undefined : git(root, "cat-file", "blob", blob);
		},
		contains: (commit) => holds("merge-base", "--is-ancestor", commit, head),
		unchangedSince: (commit, file) => holds("diff-tree", "-r", "--quiet", commit, head, "--", file),
	};
}

function counted(count: number, what: string): string {
	return `${count} ${what}${count === 1 ? "" : "s"}`;
}

export function main(argv: readonly string[]): number {
	// pnpm passes its own "--" on, behind the root that the package script names.
	const separator = argv.indexOf("--");
	const args = separator === 0 || separator === 1 ? argv.toSpliced(separator, 1) : argv;
	const [folder, mode, ...rest] = args;
	if (args.length <= 2 && ["--help", "-h"].includes(args.at(-1) ?? "")) {
		console.log(usage);
		return 0;
	}
	const structureOnly = mode === "--structure-only";
	if (
		!folder ||
		folder.startsWith("-") ||
		rest.length > 0 ||
		(mode !== undefined && !structureOnly)
	) {
		console.error(usage);
		return 2;
	}
	try {
		const root = repositoryRoot(folder);
		const ledger = checkThreatLedger(sourceText(root, ledgerFile));
		const { structure, unresolved } = ledger;
		const open = structureOnly ? unresolved : resolveThreatEvidence(ledger, checkedOut(root));
		for (const { line, rule, id } of [...structure, ...open])
			console.error(`${ledgerFile}:${line}: ${rule}${id === undefined ? "" : ` ${id}`}`);
		const rows = new Set(open.map(({ id }) => id).filter((id) => !id?.startsWith("E")));
		console.log(
			`launch threats: ${counted(structure.length, "structure problem")}, ${counted(rows.size, "open row")}${structureOnly ? "; not a release pass" : ""}`,
		);
		return structure.length > 0 || (!structureOnly && open.length > 0) ? 1 : 0;
	} catch {
		console.error("launch threats: missing, linked, unreadable or invalid input");
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
