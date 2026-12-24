import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals } from "./scan-check.ts";

// A name bound to a child process function in several places, each call by it judged as a call of
// the function it holds there.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const IMPORTS =
	'import * as cp from "node:child_process";\nimport { exec, execFileSync, fork, spawnSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\n';
const PLACED = 'fileURLToPath(new URL("./x.mjs", import.meta.url))';

// Each function with a call the reader reads and one it refuses.
const CHILDREN: readonly (readonly [fn: string, read: string, refused: string])[] = [
	["execFileSync", `run(process.execPath, [${PLACED}]);`, 'run("/bin/sh", ["-c", "x"]);'],
	["spawnSync", `run(process.execPath, [${PLACED}]);`, 'run("/bin/sh", ["-c", "x"]);'],
	["exec", 'run("git status");', 'run("sh ./gen/x.sh");'],
	["fork", `run(${PLACED});`, 'run("./gen/x.mjs");'],
];

// The places that bind a name twice, each given what its two bodies hold.
type Shape = (first: string, second: string) => string;
const SHAPES: readonly (readonly [string, Shape])[] = [
	["two blocks", (a, b) => `{\n${a}\n}\n{\n${b}\n}\n`],
	["two functions", (a, b) => `function f() {\n${a}\n}\nfunction g() {\n${b}\n}\n`],
	["two arrows", (a, b) => `const f = () => {\n${a}\n};\nconst g = () => {\n${b}\n};\n`],
	["two methods", (a, b) => `class K {\n\tf() {\n${a}\n\t}\n\tg() {\n${b}\n\t}\n}\n`],
	[
		"two test callbacks",
		(a, b) => `it("a", () => {\n${a}\n});\nit("b", async () => {\n${b}\n});\n`,
	],
	["an outer one first", (a, b) => `${a}\n{\n${b}\n}\n`],
	["an outer one last", (a, b) => `{\n${b}\n}\n${a}\n`],
	["one in the other's function", (a, b) => `function f() {\n${a}\nreturn () => {\n${b}\n};\n}\n`],
	["an if and its else", (a, b) => `if (c) {\n${a}\n} else {\n${b}\n}\n`],
	["a try and its catch", (a, b) => `try {\n${a}\n} catch {\n${b}\n}\n`],
];

const held = (value: string, use: string): string => `const run = ${value};\n${use}`;

// Two bindings of unlike values, by what the scanner refuses.
const UNLIKE: readonly (readonly [label: string, text: string, refused: readonly string[]])[] = [
	[
		"exec, then execFileSync",
		`{\n${held("exec", 'run("sh ./gen/x.sh");')}\n}\n{\n${held("execFileSync", 'run("git", ["status"]);')}\n}\n`,
		["exec:unread"],
	],
	[
		"execFileSync, then exec",
		`{\n${held("execFileSync", 'run("git", ["status"]);')}\n}\n{\n${held("exec", 'run("sh ./gen/x.sh");')}\n}\n`,
		["exec:unread"],
	],
	[
		"an import, and a const that shadows it",
		'exec("sh ./gen/x.sh");\nfunction f() {\n\tconst exec = execFileSync;\n\texec("git", ["status"]);\n}\n',
		["exec:unread"],
	],
	[
		"patterns of two loads",
		'async function f() {\n\tconst { exec: run } = await import("node:child_process");\n\trun("sh ./gen/x.sh");\n}\nasync function g() {\n\tconst { execFileSync: run } = await import("node:child_process");\n\trun("git", ["status"]);\n}\n',
		["exec:unread"],
	],
	[
		"patterns of two loads, each call read",
		'async function f() {\n\tconst { exec: run } = await import("node:child_process");\n\trun("git status");\n}\nasync function g() {\n\tconst { execFileSync: run } = await import("node:child_process");\n\trun("git", ["status"]);\n}\n',
		[],
	],
	[
		"two patterns in one block",
		'var { exec: run } = await import("node:child_process");\nrun("git status");\nvar { execFileSync: run } = await import("node:child_process");\n',
		["run:unread"],
	],
	[
		"a function, and the whole module",
		'{\n\tconst c = execFileSync;\n\tc("git", ["status"]);\n}\n{\n\tconst c = cp;\n\tc.execFileSync("/bin/sh", ["-c", "x"]);\n}\n',
		["execFileSync:unread"],
	],
	[
		"an alias of each",
		`{\n${held("execFileSync", 'const go = run;\ngo("git", ["status"]);')}\n}\n{\n${held("exec", 'const go = run;\ngo("sh ./gen/x.sh");')}\n}\n`,
		["exec:unread"],
	],
	[
		"promisified ones",
		`{\n${held("promisify(exec)", 'run("git status");')}\n}\n{\n${held("promisify(exec)", 'run("sh ./gen/x.sh");')}\n}\n`,
		["exec:unread"],
	],
	[
		"vi.mocked's, and the function itself",
		`{\n${held("vi.mocked(execFileSync)", 'run.mockReturnValue("");')}\n}\n{\n${held("execFileSync", 'run.mockReturnValue("");')}\n}\n`,
		["execFileSync:unread"],
	],
	[
		"vi.mocked's in both",
		`{\n${held("vi.mocked(execFileSync)", 'run.mockReturnValue("");')}\n}\n{\n${held("vi.mocked(execFileSync)", 'run.mockReturnValue("");')}\n}\n`,
		[],
	],
	[
		"one handed on in the second",
		`{\n${held("execFileSync", 'run("git", ["status"]);')}\n}\n{\n${held("execFileSync", "go(run);")}\n}\n`,
		["execFileSync:unread"],
	],
];

describe("a name bound to a child process function in several places", () => {
	it("has each place's calls judged", () => {
		for (const [shape, make] of SHAPES) {
			for (const [fn, read, refused] of CHILDREN) {
				const text = `${IMPORTS}${make(held(fn, read), held(fn, refused))}`;
				expect([shape, fn, refusals(text)]).toEqual([shape, fn, [`${fn}:unread`]]);
				const other = `${IMPORTS}${make(held(fn, refused), held(fn, read))}`;
				expect([shape, fn, refusals(other)]).toEqual([shape, fn, [`${fn}:unread`]]);
			}
		}
	});

	it("passes where each place's calls are ones the reader reads", () => {
		for (const [shape, make] of SHAPES) {
			for (const [fn, read] of CHILDREN) {
				const text = `${IMPORTS}${make(held(fn, read), held(fn, read))}`;
				expect([shape, fn, refusals(text)]).toEqual([shape, fn, []]);
			}
		}
	});

	it("is read as nothing of a child's where it holds something else", () => {
		for (const [fn, read, refused] of CHILDREN) {
			const text = `${IMPORTS}{\n${held(fn, read)}\n}\n{\n${held("(...words) => words", refused)}\n}\n`;
			expect([fn, refusals(text)]).toEqual([fn, []]);
		}
	});

	it("refuses a parameter whose default is one", () => {
		for (const [fn, read] of CHILDREN) {
			for (const parameter of [`run = ${fn}`, `{ run = ${fn} }`]) {
				const text = `${IMPORTS}{\n${held(fn, read)}\n}\nconst f = (${parameter}) => {\n${read}\n};\n`;
				expect([parameter, refusals(text)]).toEqual([parameter, [`${fn}:unread`]]);
			}
		}
	});

	it("is read as what its own block binds", () => {
		for (const [label, text, refused] of UNLIKE) {
			expect([label, refusals(`${IMPORTS}${text}`)]).toEqual([label, refused]);
		}
	});

	it("is followed past its first binding", () => {
		const first = scannerCopy(
			copies,
			"if (known.some(same)) return;",
			"if (known.length > 0) return;",
		);
		for (const [fn, read, refused] of CHILDREN) {
			const text = `${IMPORTS}{\n${held(fn, read)}\n}\n{\n${held(fn, refused)}\n}\n`;
			expect([fn, refusals(text), refusals(text, "a.mts", first)]).toEqual([
				fn,
				[`${fn}:unread`],
				[],
			]);
		}
	});
});
