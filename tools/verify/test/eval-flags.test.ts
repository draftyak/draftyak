import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	CHECKS_EXEC,
	CHILDREN,
	checkedRows,
	KIT_EXEC,
	scannedRows,
	scannerCopy,
} from "./module-rows.ts";
import type { TempRepo } from "./temp-repo.ts";

// The flags that give node code in place of a script, where a program that may be node by another
// name reads its options.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const DIRECT: Readonly<Record<string, string>> = {
	"-e after an option": `${CHILDREN}execFileSync("ps", ["--no-warnings", "-e", "1"]);`,
	"--eval after an option": `${CHILDREN}execFileSync("ps", ["--x", "--eval", "1"]);`,
	"-p after an option": `${CHILDREN}spawnSync("ps", ["--x", "-p", "1"]);`,
	"-pe after an option": `${CHILDREN}spawnSync("ps", ["--x", "-pe", "1"]);`,
	"the - of stdin after an option": `${CHILDREN}spawnSync("ps", ["--x", "-"]);`,
	"--input-type after an option": `${CHILDREN}spawnSync("ps", ["--x", "--input-type=module"]);`,
	"-e after an option's =value": `${CHILDREN}spawnSync("ps", ["--title=t", "-e", "1"]);`,
	"-e in a list a name holds": `${CHILDREN}const words = ["--x", "-e", "1"];\nspawn("ps", words);`,
};
const VALUE: Readonly<Record<string, string>> = {
	"-e after an option's value": `${CHILDREN}execFileSync("ps", ["--title", "t", "-e", "1"]);`,
};
const UNREAD_VALUE: Readonly<Record<string, string>> = {
	"-e after a word the reader can't read and its value": `${CHILDREN}export function f(flag: string) {\n\treturn spawnSync("ps", [flag, "t", "-e", "1"]);\n}`,
};
const UNREAD: Readonly<Record<string, string>> = {
	...UNREAD_VALUE,
	"-e after a word the reader can't read": `${CHILDREN}export function f(flag: string) {\n\treturn spawnSync("ps", [flag, "-e", "1"]);\n}`,
	"-e after a spread": `${CHILDREN}export function f(flags: string[]) {\n\treturn spawnSync("ps", [...flags, "-e", "1"]);\n}`,
};
const LINES: Readonly<Record<string, string>> = {
	"a command line's -e after an option": `${CHILDREN}execSync("ps --no-warnings -e 1");`,
	"a second command's -p after an option": `${CHILDREN}execSync("git status && ps --x -p 1");`,
};
const LINE_VALUE: Readonly<Record<string, string>> = {
	"a command line's -e after an option's value": `${CHILDREN}execSync("ps --title t -e 1");`,
};
const KIT: Readonly<Record<string, string>> = {
	"-e after an option through the kit's exec": `${KIT_EXEC}exec("ps", ["--x", "-e", "1"]);`,
};
const CHECKS: Readonly<Record<string, string>> = {
	"-e after an option through the checks' exec": `${CHECKS_EXEC}exec("ps", ["--x", "-e", "1"]);`,
};
const CHECKS_UNREAD: Readonly<Record<string, string>> = {
	"-e after a word the reader can't read through the checks' exec": `${CHECKS_EXEC}export function f(flag: string) {\n\treturn exec("ps", [flag, "-e", "1"]);\n}`,
};
const FLAGGED = {
	...DIRECT,
	...VALUE,
	...UNREAD,
	...LINES,
	...LINE_VALUE,
	...KIT,
	...CHECKS,
	...CHECKS_UNREAD,
};

const EQUALS: Readonly<Record<string, string>> = {
	"ps with an option's =value and a word before -p": `${CHILDREN}spawnSync("ps", ["--columns=80", "x", "-p", "1"]);`,
};
const PAST: Readonly<Record<string, string>> = {
	...EQUALS,
	"ps with a word before -p": `${CHILDREN}execFileSync("ps", ["x", "-p", "1"]);`,
	"ps with a word before -p in a command line": `${CHILDREN}execSync("ps x -p 1");`,
	"ps with a word before -p through the checks' exec": `${CHECKS_EXEC}exec("ps", ["x", "-p", "1"]);`,
	"ps with an option's value and a word before -p": `${CHILDREN}spawnSync("ps", ["--columns", "80", "x", "-p", "1"]);`,
	"git log -p": `${CHILDREN}execFileSync("git", ["log", "-p"]);`,
	"git log -p -n 1 in a command line": `${CHILDREN}execSync("git log -p -n 1");`,
};
const READ = {
	...PAST,
	"ps with options of its own": `${CHILDREN}spawnSync("ps", ["-A", "-o", "pid"]);`,
	"ps with its options second": `${CHILDREN}spawnSync("ps", { encoding: "utf8" });`,
	"tasklist with a list the reader can't read": `${CHILDREN}export function f(words: string[]) {\n\treturn spawnSync("tasklist", ["/V"].concat(words), {});\n}`,
};

// Each rule of the option section's reading, its text in lib/imports.ts and what replaces it in a
// copy, and the rows whose verdict the copy turns around.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a child's list past its first word",
		"const flagged = codeFlag(words);",
		'const flagged = NODE_CODE.test(words?.[0] ?? "");',
		{ ...DIRECT, ...VALUE, ...UNREAD, ...KIT },
	],
	[
		"a command line's words past the first",
		"runs(program) || codeFlag(rest)",
		'runs(program) || NODE_CODE.test(rest[0] ?? "")',
		{ ...LINES, ...LINE_VALUE },
	],
	[
		"a runner's list past its first word",
		"codeFlag(read.map((item) => placedWord(item.word)))",
		'NODE_CODE.test(read[0]?.word ?? "")',
		{ ...CHECKS, ...CHECKS_UNREAD },
	],
	[
		"the word after an option, which may be its value",
		"if (!option && !value) return false;",
		"if (!option) return false;",
		{ ...VALUE, ...UNREAD_VALUE, ...LINE_VALUE },
	],
	[
		"a word the reader can't read, which may be an option",
		'const option = word.startsWith("-") || word === UNPLACED_PROGRAM;',
		'const option = word.startsWith("-");',
		{ ...UNREAD, ...CHECKS_UNREAD },
	],
	[
		"the first word that is no option, where the section ends",
		"if (!option && !value) return false;",
		"",
		PAST,
	],
	[
		"an option's =value, which leaves the next word its own",
		'value = option && !word.includes("=");',
		"value = option;",
		EQUALS,
	],
];

describe("a flag that gives node code among a program's options", () => {
	it("refuses each of node's flags after options, their values and words the reader can't read, and reads a program's own words after its first that is no option", {
		timeout: 120_000,
	}, async () => {
		expect(await checkedRows(repos, { ...FLAGGED, ...READ })).toEqual(Object.keys(FLAGGED));
	});

	it.each(RULES)("mutations: %s", { timeout: 120_000 }, (_rule, from, to, turned) => {
		const all = { ...FLAGGED, ...READ };
		const copied = scannedRows(all, scannerCopy(copies, from, to));
		expect(Object.keys(all).filter((row) => copied.includes(row) !== row in FLAGGED)).toEqual(
			Object.keys(all).filter((row) => row in turned),
		);
	});
});
