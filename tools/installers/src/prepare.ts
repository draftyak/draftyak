import path from "node:path";
import { parseArgs } from "node:util";
import { run } from "../../verify/lib/spawn.ts";
import { codesignWith, type Runner, reason } from "./commands.ts";
import { assertOutside, newFolder, publish, stageFolder } from "./folders.ts";
import { signNested } from "./sign-macos.ts";
import { checkStage, copyStage, type Stage } from "./stage.ts";
import { hostTarget, type InstallerTarget } from "./targets.ts";

export interface PrepareOptions {
	readonly stage: string;
	readonly out: string;
	readonly target?: InstallerTarget;
}

/**
 * Copies a stage to `out` with the bytes that will be released. On macOS that means its programs
 * are signed first, because their signatures change them.
 */
export async function prepareStage(options: PrepareOptions, runner: Runner = run): Promise<Stage> {
	const target = options.target ?? hostTarget();
	const out = newFolder(options.out);
	const stage = checkStage(stageFolder(options.stage), target);
	assertOutside(stage.root, out);
	return publish(out, async (work) => {
		const copy = copyStage(stage, path.join(work, "stage"));
		const result =
			target.platform === "darwin" ? await signNested(copy, codesignWith(runner)) : copy;
		return { folder: copy.root, result: { ...result, root: out } };
	});
}

const usage = `usage: pnpm --filter @draftyak/installers installers:prepare --stage <folder> --out <new folder>
  Copies a release stage that bundle-hub made to <new folder>, ready for its release manifest.
  On macOS the programs in the copy are signed first, with signatures that need no credential.
  Nothing in <new folder> may change afterwards. The README beside this tool has the next steps.
  Give full paths, because pnpm runs this command in tools/installers.`;

export async function main(argv: readonly string[], runner: Runner = run): Promise<number> {
	try {
		const { values } = parseArgs({
			args: argv[0] === "--" ? argv.slice(1) : [...argv],
			options: { stage: { type: "string" }, out: { type: "string" }, help: { type: "boolean" } },
		});
		if (values.help) {
			console.log(usage);
			return 0;
		}
		if (!values.stage || !values.out) throw new Error("--stage and --out are required");
		const { version, files } = await prepareStage({ stage: values.stage, out: values.out }, runner);
		console.log(
			`installers: ${files.length + 1} files of version ${version} are ready for the release manifest`,
		);
		return 0;
	} catch (error) {
		console.error(`installers: ${reason(error)}`);
		return 1;
	}
}

if (typeof import.meta.main !== "boolean") {
	console.error("nothing ran: this Node can't say if it started this file (see .node-version)");
	process.exit(1);
}
if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
