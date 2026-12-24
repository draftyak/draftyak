import path from "node:path";
import { parseArgs } from "node:util";
import { guardRelease, type Scope } from "./guard.ts";
import { localPath, read } from "./integrity.ts";

const defaultRepo = path.resolve(import.meta.dirname, "../../..");
const usage = `usage: pnpm --filter @draftyak/release-guard guard:release --manifest <release.json> --root <staged-directory> [--repo <repository>] [--scope full|desktop|artifacts] [--json]
  Read-only inspection. The manifest must live outside the staged directory.
  Default scope full fails until every release gate has a real product inspector.
  Scope desktop judges one target's installer and staged bundle; a pass is not approval to publish.
  Scope artifacts validates supplied artifacts only; success is not release approval.
  No arguments: usage and exit 2. --help: exit 0. Findings: exit 1. Input errors: exit 2.`;

const limits: Readonly<Record<Scope, string>> = {
	full: "",
	desktop: " (a pass is not approval to publish)",
	artifacts: " (not release readiness)",
};
const isScope = (value: string): value is Scope => Object.hasOwn(limits, value);

export async function main(argv: readonly string[]): Promise<number> {
	try {
		const { values } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			options: {
				manifest: { type: "string" },
				root: { type: "string" },
				repo: { type: "string" },
				scope: { type: "string", default: "full" },
				json: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			},
		});
		if (values.help) {
			console.log(usage);
			return 0;
		}
		if (!values.manifest || !values.root || !isScope(values.scope)) {
			console.error(usage);
			return 2;
		}
		const input = localPath(values.manifest);
		const root = localPath(values.root);
		const repo = localPath(values.repo ?? defaultRepo);
		const manifestText = read(path.dirname(input), path.basename(input)).toString("utf8");
		let manifest: unknown;
		try {
			manifest = JSON.parse(manifestText);
		} catch {
			throw new Error("invalid release manifest JSON");
		}
		const report = await guardRelease(manifest, { root, repo, scope: values.scope });
		if (values.json) console.log(JSON.stringify(report, null, 2));
		else {
			for (const warning of report.warnings ?? [])
				console.log(`warning: ${warning.check}: ${warning.reason}`);
			for (const finding of report.findings) console.log(`${finding.check}: ${finding.reason}`);
			console.log(
				`release-guard: ${report.findings.length} findings; ${report.checks.length} checks passed; scope ${report.scope}${limits[report.scope]}`,
			);
		}
		return report.findings.length ? 1 : 0;
	} catch (error) {
		console.error(`release-guard: ${error instanceof Error ? error.message : String(error)}`);
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
