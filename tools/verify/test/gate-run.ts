import path from "node:path";
import { expect } from "vitest";
import { reservedWord } from "../../../reserved-tests.ts";
import { type GateOptions, ROOT_SCRIPTS, runGate } from "../lib/gate.ts";
import { STOP_LINE } from "../reserved-tripwire.ts";
import {
	fixtureBiome,
	gitEnvOf,
	ownPackageManager,
	ownWorkspace,
	readerSpy,
	realGit,
	scrub,
	spawnSpy,
	type TempRepo,
	tempRepo,
} from "./temp-repo.ts";

// A workspace the gate passes, with the root scripts a workflow starts, and the file each one runs.
export const GATE_TREE: Readonly<Record<string, string>> = {
	...Object.fromEntries(
		Object.values(ROOT_SCRIPTS).map((script) => [script.split(" ")[1] ?? "", "export {};\n"]),
	),
	"pnpm-workspace.yaml": ownWorkspace,
	"package.json": `${JSON.stringify({ name: "fixture", private: true, type: "module", packageManager: ownPackageManager, scripts: ROOT_SCRIPTS })}\n`,
	"biome.json": fixtureBiome,
	"packages/a/package.json": '{ "name": "a" }\n',
};

export interface GateRun {
	// Changes the checkout once everything is written.
	readonly last?: (repo: TempRepo) => void;
	// A changed copy of the gate's module, to run in the real one's place.
	readonly copy?: typeof import("../lib/gate.ts");
}

// What the whole gate refuses, as "path (kind)", sorted, in a committed checkout of `files` beside
// a workspace it passes, with `ignored` written after the commit; nothing for a gate that passes.
// Every open of a reserved or an absolute path is refused. The checkout goes in `repos`, for the
// caller to remove.
export async function gateRefusals(
	repos: TempRepo[],
	files: Readonly<Record<string, string>>,
	ignored: Readonly<Record<string, string>> = {},
	{ last, copy }: GateRun = {},
): Promise<string[]> {
	const repo = tempRepo();
	repos.push(repo);
	for (const [file, text] of Object.entries({ ...GATE_TREE, ...files })) repo.write(file, text);
	repo.commit();
	repo.ignore(...Object.keys(ignored));
	for (const [file, text] of Object.entries(ignored)) repo.write(file, text);
	last?.(repo);
	const spy = readerSpy(repo.dir, (rel) => reservedWord.test(rel) || path.isAbsolute(rel));
	const options: GateOptions = {
		root: repo.dir,
		names: true,
		env: gitEnvOf(repo),
		fs: spy.fs,
		git: spawnSpy(realGit(repo)).git,
		allowedRoots: [],
		allowedDocs: [],
	};
	const run = await (copy === undefined ? runGate(options) : copy.runGate(options));
	expect(spy.refused).toEqual([]);
	if (run.ok) return [];
	return run.lines
		.filter((line) => line !== STOP_LINE)
		.flatMap((line) => scrub(line.slice(line.lastIndexOf(": ") + 2)).split(", "))
		.filter((entry) => entry.endsWith(")"))
		.sort();
}
