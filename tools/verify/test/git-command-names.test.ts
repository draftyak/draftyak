import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { ANY_GIT_WORD } from "./module-rows.ts";
import { type LibraryChange, mutatedLibrary } from "./temp-repo.ts";

type Imports = typeof imports;

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Node's own loader, which holds far less of a copy than Vitest's module runner.
const load = createRequire(import.meta.url);

const CP = 'import { execFileSync, execSync, spawnSync } from "node:child_process";\n';

// The calls the scanner refuses of a sample's children.
function refusedCalls(lib: Imports, sample: string): string[] {
	const scan = lib.scanModule(`${CP}${sample}\n`);
	return scan.unplaced.filter(({ why }) => why === "unread").map(({ call }) => call);
}

// The scanner of a copy of the gate's library with these changes.
function scannerOf(changes: readonly LibraryChange[]): Imports {
	const at = mutatedLibrary(copies, changes);
	return load(fileURLToPath(at("tools/verify/lib/imports.ts"))) as Imports;
}

// git given a command that may run a program, by another name for the command or by its word with
// .exe, by its label, with the call refused.
const RUNS: readonly (readonly [string, string, string])[] = [
	[
		"init-db with --template=<dir>",
		'spawnSync("git", ["init-db", "--template=gen/tpl", "gen/r2"]);',
		"spawnSync",
	],
	[
		"init-db with --template <dir>",
		'spawnSync("git", ["init-db", "--template", "gen/tpl", "gen/r2"]);',
		"spawnSync",
	],
	[
		"init-db with a prefix of --template",
		'execFileSync("git", ["init-db", "--templ=gen/tpl"]);',
		"execFileSync",
	],
	["init-db in a command line", 'execSync("git init-db --template=gen/tpl gen/r2");', "execSync"],
	[
		"init.exe with --template",
		'spawnSync("git", ["init.exe", "--template=gen/tpl", "gen/r2"]);',
		"spawnSync",
	],
	[
		"init-db.exe with --template",
		'spawnSync("git", ["init-db.exe", "--template", "gen/tpl"]);',
		"spawnSync",
	],
	[
		"clone.exe with --upload-pack",
		'spawnSync("git", ["clone.exe", "--upload-pack=./gen/x", "a", "b"]);',
		"spawnSync",
	],
	[
		"config.exe given a key that runs a program",
		'spawnSync("git", ["config.exe", "core.sshCommand", "./gen/x"]);',
		"spawnSync",
	],
	[
		"filter-branch.exe",
		'spawnSync("git", ["filter-branch.exe", "--tree-filter", "./gen/x"]);',
		"spawnSync",
	],
	[
		"clone.exe in a command line",
		'execSync("git clone.exe --upload-pack=./gen/x a b");',
		"execSync",
	],
];

// git given commands that run no program, by any of their names.
const READS = [
	'spawnSync("git", ["init-db", "gen/r2"]);',
	'spawnSync("git", ["init", "gen/r2"]);',
	'execSync("git init-db gen/r2");',
	'spawnSync("git", ["stage", "x"]);',
];

// Each rule of git's command reading in lib/imports.ts, what replaces it in a copy that takes any
// word for one of git's own commands, as a word with .exe is none, and the rows the copy lets
// through.
const RULES: readonly (readonly [string, string, string, readonly string[]])[] = [
	[
		"the command read for its word",
		"const command = gitCommand(words[k]);",
		"const command = words[k]?.toLowerCase();",
		RUNS.map(([label]) => label),
	],
	[
		"a command's other name",
		'new Map([["init-db", "init"]])',
		"new Map()",
		[
			"init-db with --template=<dir>",
			"init-db with --template <dir>",
			"init-db with a prefix of --template",
			"init-db in a command line",
			"init-db.exe with --template",
		],
	],
	[
		"a word's .exe",
		'const name = word?.toLowerCase().replace(/\\.exe$/, "");',
		"const name = word?.toLowerCase();",
		[
			"init.exe with --template",
			"init-db.exe with --template",
			"clone.exe with --upload-pack",
			"config.exe given a key that runs a program",
			"filter-branch.exe",
			"clone.exe in a command line",
		],
	],
];

function sample(label: string): string {
	const row = RUNS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no sample "${label}"`);
	return row[1];
}

describe("git's command names", () => {
	it.each(RUNS)("refuses %s", (_label, text, call) => {
		expect(refusedCalls(imports, text)).toEqual([call]);
	});

	it.each(READS)("reads %s", (text) => {
		expect(refusedCalls(imports, text)).toEqual([]);
	});

	it("mutations: each rule of the reading removed lets its own rows through", {
		timeout: 120_000,
	}, () => {
		const any = scannerOf([ANY_GIT_WORD]);
		for (const [label, text, call] of RUNS) {
			expect([label, refusedCalls(any, text)]).toEqual([label, [call]]);
		}
		for (const [rule, from, to, labels] of RULES) {
			const copy = scannerOf([ANY_GIT_WORD, { file: "tools/verify/lib/imports.ts", from, to }]);
			for (const label of labels) {
				expect([rule, label, refusedCalls(copy, sample(label))]).toEqual([rule, label, []]);
			}
			for (const text of READS)
				expect([rule, text, refusedCalls(copy, text)]).toEqual([rule, text, []]);
		}
	});
});
