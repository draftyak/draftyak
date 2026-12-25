import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A shell gives a command the variables of the NAME=value words before it, as a child's env object
// gives its program its entries.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const LEAD = 'import { exec, execSync, spawn } from "node:child_process";\n';
const inLine = (line: string, call = "execSync", scanner?: Scanner): string[] =>
	refusals(`${LEAD}${call}(${JSON.stringify(line)});\n`, "a.mts", scanner);
const inEnv = (name: string, value: string): string[] =>
	refusals(`${LEAD}execSync("git status", { env: { ${name}: ${JSON.stringify(value)} } });\n`);

// Variables that give git a program, a config or a repository to read, and Node a module; and ones
// that give neither.
const LOADING: readonly (readonly [string, string])[] = [
	["PATH", "/tmp/evil"],
	["GIT_CONFIG_GLOBAL", "./gen/c"],
	["GIT_DIR", "./gen/d"],
	["git_dir", "./gen/d"],
	["GIT_SSH_COMMAND", "./gen/x.sh"],
	["NODE_OPTIONS", "--import=./gen/x.mjs"],
];
const OTHER: readonly (readonly [string, string])[] = [
	["CI", "1"],
	["FORCE_COLOR", "1"],
	["GIT_CONFIG_NOSYSTEM", "1"],
	["GIT_TERMINAL_PROMPT", "0"],
];

// The places a shell reads such a word in, and those in lines another rule may refuse too.
const DIR = "GIT_DIR=./gen/d";
const PLACES: readonly string[] = [
	`git fetch; ${DIR} git status`,
	`git fetch && ${DIR} git status`,
	`git fetch || ${DIR} git status`,
	`git log | ${DIR} git status`,
	`git fetch & ${DIR} git status`,
	`git fetch\n${DIR} git status`,
	`(${DIR} git status)`,
	`! ${DIR} git status`,
	`${DIR}; git status`,
	`${DIR}\ngit status`,
	`CI=1 ${DIR} git status`,
	`CI=1\t${DIR}\tgit status`,
	`>out ${DIR} git status`,
	`>|echo ${DIR} git status`,
	`>"a echo" ${DIR} git status`,
	`CI=1 >out ${DIR} git status`,
	'GIT_DIR="./gen/d" git status',
	"GIT_DIR='./gen echo' git status",
];
const UNPLACED: readonly string[] = [
	`if ${DIR} git status; then git log; fi`,
	`while git fetch; do ${DIR} git status; done`,
	`2>/dev/null ${DIR} git status`,
	`2>&1 ${DIR} git status`,
	`X+=1 ${DIR} git status`,
	"X+=1 git -c core.pager=./gen/x log",
	"PATH+=:/tmp/evil git status",
];

// Values another reading ends early, and takes the program from.
const UNREAD: readonly string[] = [
	'X="a echo" git -c core.pager=./gen/x log',
	"X='a;echo' git -c core.pager=./gen/x log",
	"X=a!echo git -c core.pager=./gen/x log",
	"X=a\u00a0echo git -c core.pager=./gen/x log",
	"X=a\recho git -c core.pager=./gen/x log",
];

// Lines that set no such variable: none at all, or a word of the same form after the program.
const READ: readonly string[] = [
	"git status",
	"CI= git status",
	'CI="1" git status',
	"CI='' git status",
	"TZ='UTC' git log",
	"X=a=b,c:d/e.f git status",
	"CI=1; git status",
	"CI=1 NO_COLOR=1 git fetch && FORCE_COLOR=1 git status",
	"CI=1 git status > out",
	`git log -S ${DIR}`,
	'git commit -m "PATH=/tmp/evil is set"',
];

describe("the variables an exec line gives its commands", () => {
	it("are judged as the entries of a child's env object", () => {
		for (const [names, refused] of [
			[LOADING, true],
			[OTHER, false],
		] as const) {
			for (const [name, value] of names) {
				const line = `${name}=${value} git status`;
				expect([name, inEnv(name, value)]).toEqual([name, refused ? ["execSync:unread"] : []]);
				for (const call of ["exec", "execSync"]) {
					expect([line, inLine(line, call)]).toEqual([line, refused ? [`${call}:unread`] : []]);
				}
			}
		}
	});

	it("are read wherever a command of the line starts", () => {
		for (const line of [...PLACES, ...UNPLACED]) {
			expect([line, inLine(line)]).toEqual([line, ["execSync:unread"]]);
		}
	});

	it("are refused where the program after them can't be placed", () => {
		for (const line of UNREAD) expect([line, inLine(line)]).toEqual([line, ["execSync:unread"]]);
	});

	it("leave a line as it is where they are any others", () => {
		for (const line of READ) expect([line, inLine(line)]).toEqual([line, []]);
		const node = inLine("node ./x.mjs");
		expect([node, inLine("FORCE_COLOR=1 node ./x.mjs")]).toEqual([["execSync:unread"], node]);
	});

	it("are refused through env, and through a shell another call turns on", () => {
		for (const [name, value] of LOADING) {
			const line = `${name}=${value} git`;
			expect([line, inLine(`env ${line} status`)]).toEqual([line, ["execSync:unread"]]);
			for (const words of ["", ' ["status"],']) {
				const text = `${LEAD}spawn(${JSON.stringify(line)},${words} { shell: true });\n`;
				expect([text, refusals(text).length > 0]).toEqual([text, true]);
			}
		}
	});

	it("pass unread without the rule", () => {
		const unread = scannerCopy(copies, "if (commandVariables(line)) return true;", "");
		const lines = LOADING.map(([name, value]) => `${name}=${value} git status`);
		for (const line of [...lines, ...PLACES, ...UNREAD]) {
			expect([line, inLine(line, "execSync", unread)]).toEqual([line, []]);
		}
	});
});
