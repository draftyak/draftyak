import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as imports from "../lib/imports.ts";
import { RUNNERS } from "../lib/references.ts";
import { moduleRefusals } from "./module-check.ts";
import { type LibraryChange, mutatedLibrary, type TempRepo } from "./temp-repo.ts";

// Rows of the module check, each a labelled test module: every row in one checkout, read by the
// whole check, or each alone, read by the scanner or by a copy of it with one change.

type Rows = Readonly<Record<string, string>>;
type Scanner = Pick<typeof imports, "scanModule">;

const STARTS_NOTHING =
	"(command: string, ...args: unknown[]): string {\n\treturn [command, ...args].join(' ');\n}\n";

// Modules that start nothing at the paths of the kit's exec, git and docker runners and of the
// checks' exec, whose calls are read as the children they start.
const RUNNER_MODULES: Rows = {
	"spikes/kit/exec.ts": `export function exec${STARTS_NOTHING}export function execSync${STARTS_NOTHING}`,
	"spikes/kit/repo.ts": `export function git${STARTS_NOTHING}`,
	"spikes/kit/docker.ts":
		"export const runInDocker = (spec: { image: string }) => spec.image;\nexport const buildImage = (spec: { tag: string }) => spec.tag;\n",
	"tools/ci-checks/src/lib.ts": `export function exec${STARTS_NOTHING}`,
};

export const CHILDREN =
	'import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";\n';
export const KIT_EXEC = 'import { exec } from "../../spikes/kit/exec.ts";\n';
export const CHECKS_EXEC = 'import { exec } from "../../tools/ci-checks/src/lib.ts";\n';
export const KIT_GIT = 'import { git } from "../../spikes/kit/repo.ts";\n';
export const DOCKER = 'import { buildImage, runInDocker } from "../../spikes/kit/docker.ts";\n';
// A listed script by its own address, which a node child may run.
export const PLACED = 'fileURLToPath(new URL("./x.mjs", import.meta.url))';

// The change that has a copy's reader place every program a child may be.
export const PLACES_ALL: LibraryChange = {
	file: "tools/verify/lib/imports.ts",
	from: "\tname === NODE_PATH || NODE_NAME.test(name) || GIT_NAME.test(name) || PROGRAMS.test(name);\n",
	to: "\ttrue;\n",
};

// The change that has a copy's reader take any word for one of git's own commands.
export const ANY_GIT_WORD: LibraryChange = {
	file: "tools/verify/lib/imports.ts",
	from: '!GIT_BUILTINS.has(words[k] ?? "")',
	to: "false",
};

// The labels of the rows the module check refuses in one checkout, and any other file it refuses, as
// it words it. The checkout goes in `repos`, for the caller to remove.
export async function checkedRows(repos: TempRepo[], rows: Rows): Promise<string[]> {
	const labels = new Map(
		Object.keys(rows).map((label, k) => [`p/test/r${String(k).padStart(3, "0")}.test.ts`, label]),
	);
	const files = [...labels].map(([file, label]) => [file, `${rows[label]}\n`]);
	const refusals = await moduleRefusals(repos, {
		...RUNNER_MODULES,
		"p/test/x.mjs": "export {};\n",
		...Object.fromEntries(files),
	});
	return refusals.map((refusal) => labels.get(refusal.replace(/: unsupported$/, "")) ?? refusal);
}

// The labels of the rows that hold a use the scanner can't place, with each runner they import read
// as the table gives it.
export function scannedRows(rows: Rows, { scanModule }: Scanner = imports): string[] {
	return Object.entries(rows)
		.filter(([, text]) => {
			const runners = new Map<string, string>();
			const shapes = new Map<string, imports.RunnerRow>();
			for (const { local, imported, specifier } of imports.importedNames(text)) {
				const row = RUNNERS.get(specifier.replace(/^(?:\.\.\/)+/, ""))?.get(imported);
				if (typeof row === "string") runners.set(local, row);
				else if (row !== undefined) shapes.set(local, row);
			}
			return scanModule(`${text}\n`, { runners, shapes }).unplaced.length > 0;
		})
		.map(([label]) => label);
}

// Node's own loader, which holds far less of a copy than Vitest's module runner.
const load = createRequire(import.meta.url);

// The scanner of a copy of the gate's library in a new folder below `base`, with `from` in
// lib/imports.ts replaced by `to`, and `others` made first.
export function scannerCopy(
	base: string,
	from: string,
	to: string,
	...others: readonly LibraryChange[]
): Scanner {
	const change = { file: "tools/verify/lib/imports.ts", from, to };
	const at = mutatedLibrary(base, [...others, change]);
	return load(fileURLToPath(at("tools/verify/lib/imports.ts"))) as Scanner;
}
