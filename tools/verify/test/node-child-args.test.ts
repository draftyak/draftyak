// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { mutatedLibrary } from "./temp-repo.ts";

type Imports = typeof imports;

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Node's own loader, which holds far less of a copy than Vitest's module runner.
const load = createRequire(import.meta.url);

const HEAD = [
	'import { execFile, execFileSync, fork, spawn, spawnSync } from "node:child_process";',
	'import { promisify } from "node:util";',
	'import { exec } from "../../spikes/kit/exec.ts";',
	'const script = fileURLToPath(new URL("./x.mjs", import.meta.url));',
	"",
].join("\n");
// The kit's exec, which the gate reads as the spawn it makes.
const RUNNERS: ReadonlyMap<string, string> = new Map([["exec", "spawn"]]);
// A backslash, so an escape reaches the scanner as source text.
const bs = "\\";

// The calls the scanner refuses of a sample's node children.
function refusedCalls(lib: Imports, sample: string): string[] {
	const scan = lib.scanModule(`${HEAD}${sample}\n`, { runners: RUNNERS });
	return scan.unplaced.filter(({ why }) => why === "unread").map(({ call }) => call);
}

// A node child on a placed script whose arguments after it may load what no reader reads, by its
// label, with the call refused.
const LOADS: readonly (readonly [string, string, string])[] = [
	[
		"spawn, an env file by =value",
		'spawn(process.execPath, [script, "--env-file=gen/.env"]);',
		"spawn",
	],
	[
		"spawn, an env file by two words",
		'spawn(process.execPath, [script, "--env-file", "gen/.env"]);',
		"spawn",
	],
	[
		"spawnSync, an env file if it exists",
		'spawnSync(process.execPath, [script, "--env-file-if-exists=gen/.env"]);',
		"spawnSync",
	],
	[
		"spawnSync, an env file if it exists by two words",
		'spawnSync(process.execPath, [script, "--env-file-if-exists", "gen/.env"]);',
		"spawnSync",
	],
	[
		"execFile with {}",
		'execFile(process.execPath, [script, "--env-file=gen/.env"], {});',
		"execFile",
	],
	[
		"execFile with no options",
		'execFile(process.execPath, [script, "--env-file", "gen/.env"]);',
		"execFile",
	],
	[
		"execFileSync",
		'execFileSync(process.execPath, [script, "--env-file=gen/.env"]);',
		"execFileSync",
	],
	[
		"an env file by underscores",
		'spawnSync(process.execPath, [script, "--env_file=gen/.env"]);',
		"spawnSync",
	],
	[
		"an env file if it exists by underscores",
		'spawnSync(process.execPath, [script, "--env_file_if_exists", "gen/.env"]);',
		"spawnSync",
	],
	["--import by =value", 'spawn(process.execPath, [script, "--import=./gen/x.mjs"]);', "spawn"],
	[
		"--import by two words",
		'spawn(process.execPath, [script, "--import", "./gen/x.mjs"]);',
		"spawn",
	],
	["--require by =value", 'spawn(process.execPath, [script, "--require=./gen/x.cjs"]);', "spawn"],
	[
		"--require by two words",
		'spawn(process.execPath, [script, "--require", "./gen/x.cjs"]);',
		"spawn",
	],
	["--loader by =value", 'spawn(process.execPath, [script, "--loader=./gen/x.mjs"]);', "spawn"],
	[
		"--loader by two words",
		'spawn(process.execPath, [script, "--loader", "./gen/x.mjs"]);',
		"spawn",
	],
	[
		"--experimental-loader by =value",
		'spawn(process.execPath, [script, "--experimental-loader=./gen/x.mjs"]);',
		"spawn",
	],
	[
		"--experimental-loader by two words",
		'spawn(process.execPath, [script, "--experimental-loader", "./gen/x.mjs"]);',
		"spawn",
	],
	[
		"--experimental-loader by an underscore",
		'spawn(process.execPath, [script, "--experimental_loader=./gen/x.mjs"]);',
		"spawn",
	],
	["-r by two words", 'spawn(process.execPath, [script, "-r", "./gen/x.cjs"]);', "spawn"],
	[
		"an env file by an escape",
		`spawn(process.execPath, [script, "--env-${bs}x66ile=gen/.env"]);`,
		"spawn",
	],
	[
		"a flag held in a const",
		'const flag = "--env-file=gen/.env";\nspawn(process.execPath, [script, flag]);',
		"spawn",
	],
	["a flag in a template", "spawn(process.execPath, [script, `--env-file=${dir}/.env`]);", "spawn"],
	["flags in a spread", "spawn(process.execPath, [script, ...flags]);", "spawn"],
	[
		"a flag joined from strings",
		'spawn(process.execPath, [script, "--env-" + "file=gen/.env"]);',
		"spawn",
	],
	[
		"execFile with plain options and then a callback",
		'execFile(process.execPath, [script, "--env-file=gen/.env"], { encoding: "utf8" }, (error) => {});',
		"execFile",
	],
	[
		"promisify(execFile)",
		'await promisify(execFile)(process.execPath, [script, "--env-file=gen/.env"]);',
		"execFile",
	],
	[
		"promisify(execFile) bound to a name",
		'const run = promisify(execFile);\nawait run(process.execPath, [script, "--require", "./gen/x.cjs"]);',
		"execFile",
	],
	["the kit's exec", 'await exec(process.execPath, [script, "--env-file=gen/.env"]);', "spawn"],
	["fork, an env file by =value", 'fork(script, ["--env-file=gen/.env"], {});', "fork"],
	["fork, an env file by two words", 'fork(script, ["--env-file", "gen/.env"]);', "fork"],
	[
		"fork, an env file if it exists",
		'fork(script, ["--env-file-if-exists=gen/.env"], { stdio: "pipe" });',
		"fork",
	],
	["fork, an env file by underscores", 'fork(script, ["--env_file=gen/.env"]);', "fork"],
	["fork, -r by two words", 'fork(script, ["-r", "./gen/x.cjs"]);', "fork"],
	["fork, a flag held in a const", 'fork(script, ["a", flag]);', "fork"],
	["fork, flags in a spread", "fork(script, [...flags]);", "fork"],
	["fork, args that go on past the literal", 'fork(script, ["a"].concat(flags), {});', "fork"],
];

// Node children on a placed script whose arguments after it are plain words that load nothing.
const READS = [
	'spawnSync(process.execPath, [script, "run", "--reporter=dot", "-v"], { encoding: "utf8" });',
	'execFile(process.execPath, [script, "a"], { encoding: "utf8" }, (error) => {});',
	'await promisify(execFile)(process.execPath, [script, "a"]);',
	'await exec(process.execPath, [script, "check"]);',
	'spawn(process.execPath, [script, "--env-files", "--imports", "-rf", "--required"]);',
	'fork(script, ["a"], { stdio: "pipe" });',
	"fork(script, [], {});",
	"fork(script);",
	'fork(script, { stdio: "pipe" });',
];

// The labels of LOADS's rows whose call `takes` accepts.
function rowsOf(takes: (call: string) => boolean): string[] {
	return LOADS.filter(([, , call]) => takes(call)).map(([label]) => label);
}

// Each rule of the check in lib/imports.ts, what replaces it in a copy, and the rows the copy lets
// through.
const RULES: readonly (readonly [string, string, string, readonly string[]])[] = [
	[
		"the check itself",
		"else if (nodeArgsLoad(tokens, found, second, 1)) report();",
		"else if (false) report();",
		rowsOf((call) => call !== "fork"),
	],
	[
		"fork's check",
		"else if (listed && nodeArgsLoad(tokens, found, second, 0)) report();",
		"else if (false) report();",
		rowsOf((call) => call === "fork"),
	],
	[
		"a value that goes on past the literal",
		"if (close !== range[1] - 1) return true;",
		"",
		["fork, args that go on past the literal"],
	],
	[
		"an env file's options",
		"env-file(?:-if-exists)?|",
		"",
		[
			"spawn, an env file by =value",
			"spawnSync, an env file if it exists by two words",
			"execFileSync",
			"an env file by underscores",
			"an env file by an escape",
			"promisify(execFile)",
			"the kit's exec",
		],
	],
	[
		"a preload's and a loader's options",
		"|import|require|loader|experimental-loader",
		"",
		[
			"--import by =value",
			"--require by two words",
			"--loader by =value",
			"--experimental-loader by two words",
			"--experimental-loader by an underscore",
			"promisify(execFile) bound to a name",
		],
	],
	[
		"an option with its =value",
		'.split("=", 1)[0]',
		"",
		["spawn, an env file by =value", "--import by =value", "--loader by =value"],
	],
	[
		"an underscore for a dash",
		'?.replaceAll("_", "-")',
		"",
		["an env file by underscores", "an env file if it exists by underscores"],
	],
	["-r", 'word === "-r" || ', "", ["-r by two words"]],
	[
		"an element that isn't a string",
		'const plain = tokens[from]?.type === "string" && to === step(tokens, from);',
		"const plain = to === step(tokens, from);",
		["a flag held in a const"],
	],
	[
		"a string that goes on",
		'const plain = tokens[from]?.type === "string" && to === step(tokens, from);',
		'const plain = tokens[from]?.type === "string";',
		["a flag joined from strings"],
	],
	[
		"an element it can't read",
		"if (word === null) return true;\n\t\tconst name",
		"if (word === null) return false;\n\t\tconst name",
		["a flag held in a const", "a flag in a template", "flags in a spread"],
	],
];

function sample(label: string): string {
	const row = LOADS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no sample "${label}"`);
	return row[1];
}

describe("a node child's arguments after its script", () => {
	it.each(LOADS)("refuses %s", (_label, text, call) => {
		expect(refusedCalls(imports, text)).toEqual([call]);
	});

	it.each(READS)("reads %s", (text) => {
		expect(refusedCalls(imports, text)).toEqual([]);
	});

	it("mutations: each rule of the check removed lets its own rows through", {
		timeout: 120_000,
	}, () => {
		for (const [rule, from, to, labels] of RULES) {
			const at = mutatedLibrary(copies, [{ file: "tools/verify/lib/imports.ts", from, to }]);
			const copy = load(fileURLToPath(at("tools/verify/lib/imports.ts"))) as Imports;
			for (const label of labels) {
				expect([rule, label, refusedCalls(copy, sample(label))]).toEqual([rule, label, []]);
			}
			for (const text of READS)
				expect([rule, text, refusedCalls(copy, text)]).toEqual([rule, text, []]);
		}
	});
});
