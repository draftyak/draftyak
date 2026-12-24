import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { PLACES_ALL } from "./module-rows.ts";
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

// A copy whose reader places every program a child may be, so that an interpreter is refused by its
// name alone, with `changes` made too.
function copyWith(...changes: LibraryChange[]): Imports {
	const at = mutatedLibrary(copies, [PLACES_ALL, ...changes]);
	return load(fileURLToPath(at("tools/verify/lib/imports.ts"))) as Imports;
}

const CP = 'import { execSync, spawnSync } from "node:child_process";\n';

// The calls the scanner refuses of a sample's children.
function refusedCalls(lib: Imports, sample: string): string[] {
	const scan = lib.scanModule(`${CP}${sample}\n`);
	return scan.unplaced.filter(({ why }) => why === "unread").map(({ call }) => call);
}

// A child whose program is an interpreter, given code or a script in gen/, which the repository
// ignores, by its label, with the call refused.
const INTERPRETERS: readonly (readonly [string, string, string])[] = [
	["cscript", 'spawnSync("cscript", ["//nologo", "gen/x.js"]);', "spawnSync"],
	["wscript", 'spawnSync("wscript", ["gen/x.js"]);', "spawnSync"],
	["mshta", 'spawnSync("mshta", ["gen/x.hta"]);', "spawnSync"],
	["php", 'spawnSync("php", ["-r", "echo 1;"]);', "spawnSync"],
	["ipython", 'spawnSync("ipython", ["-c", "1"]);', "spawnSync"],
	["jython", 'spawnSync("jython", ["gen/x.py"]);', "spawnSync"],
	["graalpy", 'spawnSync("graalpy", ["-c", "1"]);', "spawnSync"],
	["nodejs", 'spawnSync("nodejs", ["gen/x.cjs"]);', "spawnSync"],
	["tsx", 'spawnSync("tsx", ["gen/x.ts"]);', "spawnSync"],
	["ts-node given a script", 'spawnSync("ts-node", ["gen/x.ts"]);', "spawnSync"],
	["cscript in another case past .exe", 'spawnSync("CScript.EXE", ["gen/x.js"]);', "spawnSync"],
	["wscript past .exe", 'spawnSync("wscript.exe", ["gen/x.js"]);', "spawnSync"],
	["php with a version", 'spawnSync("php8.3", ["gen/x.php"]);', "spawnSync"],
	["ipython with a version", 'spawnSync("ipython3", ["-c", "1"]);', "spawnSync"],
	["cscript in a command line", 'execSync("cscript //nologo gen/x.js");', "execSync"],
	["mshta in a command line", 'execSync("mshta.exe gen/x.hta");', "execSync"],
];

// Programs whose names only start or end like an interpreter's.
const READS = ['spawnSync("phpstan", ["analyse"]);', 'spawnSync("tsc", ["-b"]);'];

// The interpreter names in lib/imports.ts, and the same with each added name taken out, or its
// version, with the rows a copy so changed lets through.
const NAMES =
	"/^(?:python[\\d.]*t?w?|pyw?|pypy[\\d.]*|perl[\\d.]*|ruby[\\d.]*w?|deno|bunx?|(?:ipython|jython|graalpy|php)[\\d.]*|nodejs|tsx|ts-node|cscript|wscript|mshta)(?:\\.exe)?$/i;";
const RULES: readonly (readonly [string, string, readonly string[]])[] = [
	[
		"every added name",
		"/^(?:python[\\d.]*t?w?|pyw?|pypy[\\d.]*|perl[\\d.]*|ruby[\\d.]*w?|deno|bunx?)(?:\\.exe)?$/i;",
		INTERPRETERS.map(([label]) => label),
	],
	["cscript", NAMES.replace("|cscript", ""), ["cscript", "cscript in another case past .exe"]],
	["wscript", NAMES.replace("|wscript", ""), ["wscript", "wscript past .exe"]],
	["mshta", NAMES.replace("|mshta", ""), ["mshta", "mshta in a command line"]],
	["php", NAMES.replace("|php)", ")"), ["php", "php with a version"]],
	["ipython", NAMES.replace("ipython|", ""), ["ipython", "ipython with a version"]],
	["jython", NAMES.replace("|jython", ""), ["jython"]],
	["graalpy", NAMES.replace("|graalpy", ""), ["graalpy"]],
	["nodejs", NAMES.replace("|nodejs", ""), ["nodejs"]],
	["tsx", NAMES.replace("|tsx", ""), ["tsx"]],
	["ts-node", NAMES.replace("|ts-node", ""), ["ts-node given a script"]],
	[
		"a version",
		NAMES.replace("(?:ipython|jython|graalpy|php)[\\d.]*", "(?:ipython|jython|graalpy|php)"),
		["php with a version", "ipython with a version"],
	],
];

function sample(label: string): string {
	const row = INTERPRETERS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no sample "${label}"`);
	return row[1];
}

describe("interpreters by name", () => {
	it.each(INTERPRETERS)("refuses %s", (_label, text, call) => {
		expect(refusedCalls(imports, text)).toEqual([call]);
	});

	it.each(READS)("refuses %s as a program it doesn't place", (text) => {
		expect(refusedCalls(imports, text)).toEqual(["spawnSync"]);
	});

	it("reads them as no interpreter, and still refuses each interpreter, where every program is placed", () => {
		const copy = copyWith();
		for (const text of READS) expect([text, refusedCalls(copy, text)]).toEqual([text, []]);
		for (const [label, text, call] of INTERPRETERS) {
			expect([label, refusedCalls(copy, text)]).toEqual([label, [call]]);
		}
	});

	it("still refuses ts-node given code, by its flag", () => {
		expect(refusedCalls(imports, 'spawnSync("ts-node", ["-e", "1"]);')).toEqual(["spawnSync"]);
	});

	it("mutations: each added name taken out lets its own rows through", {
		timeout: 120_000,
	}, () => {
		for (const [rule, to, labels] of RULES) {
			const copy = copyWith({ file: "tools/verify/lib/imports.ts", from: NAMES, to });
			for (const label of labels) {
				expect([rule, label, refusedCalls(copy, sample(label))]).toEqual([rule, label, []]);
			}
			const code = refusedCalls(copy, 'spawnSync("ts-node", ["-e", "1"]);');
			expect([rule, code]).toEqual([rule, ["spawnSync"]]);
		}
	});
});
