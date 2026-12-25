import { readFileSync } from "node:fs";
import { cliArgs, git, runCli, UsageError } from "./lib.ts";
import { prProblems } from "./pr-meta.ts";

const usage =
	"Usage: node tools/ci-checks/src/pr-preflight.ts --base <branch> [--title <title>] [--body-file <path>]";

function main(argv: readonly string[]): number {
	const given = argv[0] === "--" ? argv.slice(1) : argv;
	if (given.length === 1 && given[0] === "--help") {
		console.log(usage);
		console.log("Checks the current branch and defaults the title to the latest commit subject.");
		return 0;
	}
	const args = cliArgs(argv, ["base", "title", "body-file"]);
	if (!args.base) throw new UsageError(usage);
	const head = git(["branch", "--show-current"]).trimEnd();
	if (!head) throw new UsageError("Check out the branch you intend to submit.");
	const title = args.title ?? git(["log", "-1", "--format=%s"]).trimEnd();
	const body = args["body-file"] === undefined ? "" : readFileSync(args["body-file"], "utf8");
	const problems = prProblems({ base: args.base, head, title, body });
	for (const problem of problems) console.error(problem);
	if (problems.length) return 1;
	console.log(`PR metadata OK: ${head} into ${args.base} (${title})`);
	return 0;
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) await runCli("pr-preflight", () => main(process.argv.slice(2)));
