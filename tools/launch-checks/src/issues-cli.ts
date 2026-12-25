import { type ExecFileSyncOptionsWithStringEncoding, execFileSync } from "node:child_process";
import { checkIssueDrafts } from "./issues.ts";
import { parseMetadataYaml } from "./metadata-cli.ts";

const catalogPath = "docs/community/good-first-issues.md";
const labelsPath = ".github/labels.yml";
const usage = "usage: pnpm --filter @draftyak/launch-checks --fail-if-no-match run issues";

function readCommittedInputs() {
	const options: ExecFileSyncOptionsWithStringEncoding = {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 3 * 1024 * 1024 - 1,
	};
	// Resolve both ordinary files in one tree, even if HEAD moves between reads.
	const listing = execFileSync(
		"git",
		["ls-tree", "--full-tree", "-z", "HEAD", "--", catalogPath, labelsPath],
		options,
	);
	const entries = new Map<string, string>();
	for (const entry of listing.split("\0")) {
		const match = /^100(?:644|755) blob ([0-9a-f]+)\t([^\t]+)$/.exec(entry);
		if (match?.[1] && match[2]) entries.set(match[2], match[1]);
	}
	function read(file: string): string {
		const oid = entries.get(file);
		if (!oid) throw new Error("missing committed file");
		return execFileSync("git", ["cat-file", "blob", oid], options);
	}
	return { catalog: read(catalogPath), labels: parseMetadataYaml(read(labelsPath)) };
}

export function main(argv: string[]): number {
	if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
		console.log(usage);
		return 0;
	}
	if (argv.length !== 0) {
		console.error(usage);
		return 2;
	}
	try {
		const problems = checkIssueDrafts(readCommittedInputs());
		for (const { file, line, rule } of problems) {
			console.error(`${file}${line === undefined ? "" : `:${line}`}: ${rule}`);
		}
		console.log(`Committed issue-draft structure and labels: ${problems.length} problems.`);
		console.log("Public issue inventory and owner approval require separate verification.");
		return problems.length === 0 ? 0 : 1;
	} catch {
		console.error("Issue drafts: missing, unreadable, oversized or invalid committed input.");
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = main(process.argv.slice(2));
