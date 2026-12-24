import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { allRefused, importsCopy, moduleRefusals } from "./module-check.ts";
import { PLACES_ALL, scannerCopy } from "./module-rows.ts";
import { refusals, type Scanner } from "./scan-check.ts";
import type { LibraryChange, TempRepo } from "./temp-repo.ts";

// A child process call whose second argument is its options: Node takes an object there as them where
// the list is left out, whatever stands third.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const IMPORTS =
	'import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\n';
const PLACED = 'fileURLToPath(new URL("./x.mjs", import.meta.url))';
const LOADS = '{ env: { NODE_OPTIONS: "--import ./gen/x.mjs" } }';
const RUNS = '{ shell: "./gen/x" }';
const FNS = ["spawn", "spawnSync", "execFile", "execFileSync"] as const;

type Rows = Readonly<Record<string, (fn: string) => string>>;

// Options in the second place beside others the reader reads third, which Node drops.
const SECOND: Rows = {
	"an env": (fn) => `${fn}("ps", ${LOADS}, {});`,
	"a shell": (fn) => `${fn}("ps", ${RUNS}, {});`,
	"a name bound to an env": (fn) => `const options = ${LOADS};\n${fn}("ps", options, {});`,
	"a name bound to a shell": (fn) => `const options = ${RUNS};\n${fn}("ps", options, {});`,
	"a cast": (fn) => `${fn}("ps", ${LOADS} as never, {});`,
	"a name the file doesn't bind": (fn) => `${fn}("ps", options, {});`,
	"a parameter": (fn) => `const f = (options) => ${fn}("ps", options, {});`,
	"a call": (fn) => `${fn}("ps", options(), {});`,
};

// The same for a program that may be node, which its input or any env may hand code.
const UNPLACED: Rows = {
	"an input": (fn) => `${fn}(program, { input: "x" }, { stdio: "ignore" });`,
	"a stdin the reader can't read": (fn) => `${fn}(program, { stdio: [fd] }, { stdio: "ignore" });`,
	"any env": (fn) => `${fn}(program, { env: { A: "1" }, stdio: "ignore" }, { stdio: "ignore" });`,
};

// Options in the second place with a callback, undefined or nothing third, and node's execArgv.
const ALONE: Rows = {
	"an env alone": (fn) => `${fn}("ps", ${LOADS});`,
	"a shell alone": (fn) => `${fn}("ps", ${RUNS});`,
	"an env before a callback": (fn) => `${fn}("ps", ${LOADS}, () => {});`,
	"a shell before a callback's name": (fn) => `${fn}(program, ${RUNS}, done);`,
	"an env before undefined": (fn) => `${fn}("ps", ${LOADS}, undefined);`,
	"an execArgv for node": (fn) =>
		`${fn}(process.execPath, { execArgv: ["--import", "./gen/x.mjs"] }, {});`,
	"a name alone": (fn) => `${fn}("ps", options);`,
};

const FORKS: Readonly<Record<string, string>> = {
	"an env": `fork(${PLACED}, ${LOADS});`,
	"an execArgv": `fork(${PLACED}, { execArgv: ["--import", "./gen/x.mjs"] });`,
	"an execArgv beside others": `fork(${PLACED}, { execArgv: ["--import", "./gen/x.mjs"] }, {});`,
	"a name bound to an execArgv": `const options = { execArgv: ["--import", "./gen/x.mjs"] };\nfork(${PLACED}, options);`,
	"a name the file doesn't bind": `fork(${PLACED}, options);`,
};

// Calls Node gives no options the reader doesn't read.
const READ: Rows = {
	"a list, then options": (fn) => `${fn}("git", ["status"], { cwd });`,
	"a name bound to a list, then options": (fn) =>
		`const words = ["-A"];\n${fn}("ps", words, { cwd });`,
	"options alone": (fn) => `${fn}("ps", { cwd });`,
	"options, then a callback": (fn) => `${fn}("ps", { cwd }, () => {});`,
	"options in both places": (fn) => `${fn}("ps", { cwd }, { cwd });`,
	"a name bound to options, then others": (fn) =>
		`const options = { cwd };\n${fn}("ps", options, {});`,
	"undefined, then options": (fn) => `${fn}("ps", undefined, { cwd });`,
	"null, then options": (fn) => `${fn}("ps", null, { cwd });`,
};

// A callback in the second place, which holds no options.
const CALLBACKS: Readonly<Record<string, string>> = {
	"an arrow": 'execFile("ps", () => {});',
	"a function": 'execFile("ps", function (error) {});',
	"an arrow, then options": 'execFile("ps", () => {}, { cwd });',
	"a declared function's name": 'function done() {}\nexecFile("ps", done);',
	"a const arrow's name": 'const done = (error) => {};\nexecFile("ps", done);',
	"a function's name, then options": 'function done() {}\nexecFile("ps", done, { cwd });',
};
const NO_CALLBACKS: Readonly<Record<string, string>> = {
	"a name the file doesn't bind": 'execFile("ps", done);',
	"a function's name bound again": 'function done() {}\ndone = options;\nexecFile("ps", done);',
	"a let's name": 'let done = () => {};\nexecFile("ps", done);',
	"a name bound to a call": 'const done = options();\nexecFile("ps", done);',
	"a function's name in another block": '{\n\tfunction done() {}\n}\nexecFile("ps", done);',
	"a function's member": 'function done() {}\nexecFile("ps", done.options);',
	"a function's name in a string": 'function done() {}\nexecFile("ps", "done");',
	"a function's name after a list, whose own properties Node reads as options":
		'function done() {}\ndone.shell = "./gen/x";\nexecFile("ps", ["-A"], done);',
};

// exec's and execSync's third argument, a callback's place, with what is refused.
const EXEC: readonly (readonly [text: string, refused: readonly string[]])[] = [
	['exec("git status", {}, { shell: "./gen/x" } as never);', ["exec:unread"]],
	[`exec("git status", {}, ${LOADS} as never);`, ["exec:unread"]],
	['execSync("git status", {}, ({ shell: "./gen/x" } as never));', ["execSync:unread"]],
	[`const options = ${LOADS};\nexec("git status", {}, options as never);`, ["exec:unread"]],
	[`exec("git status", ${RUNS} as never, {});`, ["exec:unread"]],
	['exec("git status", { cwd }, done);', []],
	['exec("git status", { cwd }, () => {});', []],
	['execSync("git status", { cwd });', []],
];

// The change that has a copy read no options second where others stand third.
const ONLY_THIRD: LibraryChange = {
	file: "tools/verify/lib/imports.ts",
	from: "const early = beside && !optionless(tokens, second) ? second : null;",
	to: "const early = null as readonly [number, number] | null;",
};

const copyWith = (change: LibraryChange, ...others: readonly LibraryChange[]): Scanner => ({
	...imports,
	...scannerCopy(copies, change.from, change.to, ...others),
});

describe("a child process call's options in the list's place", () => {
	it("are read as the options in the third place are", () => {
		for (const fn of FNS) {
			for (const [label, row] of Object.entries({ ...SECOND, ...UNPLACED, ...ALONE })) {
				const said = refusals(`${IMPORTS}${row(fn)}\n`);
				expect([fn, label, said]).toEqual([fn, label, [`${fn}:unread`]]);
			}
		}
		for (const [label, text] of Object.entries(FORKS)) {
			expect([label, refusals(`${IMPORTS}${text}\n`)]).toEqual([label, ["fork:unread"]]);
		}
		const shell = `${IMPORTS}fork(${PLACED}, { shell: true });\n`;
		expect(refusals(shell)).toEqual(["shell:unread"]);
	});

	it("pass where they set nothing a child loads", () => {
		for (const fn of FNS) {
			for (const [label, row] of Object.entries(READ)) {
				expect([fn, label, refusals(`${IMPORTS}${row(fn)}\n`)]).toEqual([fn, label, []]);
			}
		}
		for (const text of [`fork(${PLACED}, { cwd });`, `fork(${PLACED}, [], { cwd });`]) {
			expect([text, refusals(`${IMPORTS}${text}\n`)]).toEqual([text, []]);
		}
	});

	it("are none where a callback stands there", () => {
		for (const [label, text] of Object.entries(CALLBACKS)) {
			expect([label, refusals(`${IMPORTS}${text}\n`)]).toEqual([label, []]);
		}
		for (const [label, text] of Object.entries(NO_CALLBACKS)) {
			expect([label, refusals(`${IMPORTS}${text}\n`)]).toEqual([label, ["execFile:unread"]]);
		}
	});

	it("are refused as an object where exec takes its callback", () => {
		for (const [text, refused] of EXEC) {
			expect([text, refusals(`${IMPORTS}${text}\n`)]).toEqual([text, refused]);
		}
	});

	it("pass a copy that reads only the third argument", () => {
		const third = copyWith(ONLY_THIRD);
		for (const fn of FNS) {
			for (const [label, row] of Object.entries(SECOND)) {
				const said = refusals(`${IMPORTS}${row(fn)}\n`, "a.mts", third);
				expect([fn, label, said]).toEqual([fn, label, []]);
			}
		}
	});

	it("are read for a program that may be node, where a copy takes any program for one it knows", () => {
		const known = copyWith(PLACES_ALL);
		const third = copyWith(ONLY_THIRD, PLACES_ALL);
		for (const fn of FNS) {
			for (const [label, row] of Object.entries(UNPLACED)) {
				const text = `${IMPORTS}${row(fn)}\n`;
				const said = [refusals(text, "a.mts", known), refusals(text, "a.mts", third)];
				expect([fn, label, ...said]).toEqual([fn, label, [`${fn}:unread`], []]);
			}
		}
	});

	it("are refused by the module check, and passed by that copy", async () => {
		const files = {
			"p/a.mts": `${IMPORTS}spawn("ps", ${LOADS}, {});\n`,
			"p/b.mts": `${IMPORTS}spawnSync("ps", ${RUNS}, {});\n`,
			"p/c.mts": `${IMPORTS}const options = ${LOADS};\nexecFile("ps", options, {});\n`,
			"p/d.mts": `${IMPORTS}execFileSync("ps", options(), {});\n`,
		};
		const third = importsCopy(copies, ONLY_THIRD.from, ONLY_THIRD.to);
		expect(await moduleRefusals(repos, files)).toEqual(allRefused(files));
		expect(await moduleRefusals(repos, files, third)).toEqual([]);
	});
});
