import { requiredPages } from "../../../apps/docs/src/required-pages.ts";
import { checkSite } from "./docs.ts";

const usage = "usage: launch-docs <built-site> [--release]";

async function check(folder: string, release: boolean): Promise<number> {
	const { pages, problems, ...counts } = await checkSite(folder);
	const missing = requiredPages.filter((page) => !pages.includes(`${page}/index.html`));
	for (const problem of problems) console.error(problem);
	for (const page of missing) console.error(`missing user page: /${page}/`);
	console.log(
		JSON.stringify({
			pages: pages.length,
			...counts,
			problems: problems.length,
			missingUserPages: missing.length,
		}),
	);
	return problems.length > 0 || (release && missing.length > 0) ? 1 : 0;
}

export async function main(argv: readonly string[]): Promise<number> {
	// pnpm passes its own "--" on, behind the folder that the package script names.
	const separator = argv.indexOf("--");
	const args = separator === 0 || separator === 1 ? argv.toSpliced(separator, 1) : argv;
	const [folder, mode, ...rest] = args;
	if (args.length <= 2 && ["--help", "-h"].includes(args.at(-1) ?? "")) {
		console.log(usage);
		return 0;
	}
	const release = mode === "--release";
	if (!folder || folder.startsWith("-") || (mode && !release) || rest.length > 0) {
		console.error(usage);
		return 2;
	}
	try {
		return await check(folder, release);
	} catch {
		console.error("docs: missing, linked, unreadable or invalid site; build it first");
		return 2;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
