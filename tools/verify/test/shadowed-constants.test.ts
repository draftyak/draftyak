import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { allRefused, importsCopy, type Library, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A constant a function binds again, used where the check could take the constant's value: Node uses
// the value the call hands the function.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const refused = (files: Readonly<Record<string, string>>, library?: Library): Promise<string[]> =>
	moduleRefusals(repos, files, library);

// The modules the constants name, listed, so that each row is refused for its own call alone.
const LISTED = { "p/src/safe.mjs": "export {};\n", "p/src/x.mjs": "export {};\n" };

const IMPORTED = `const K = "./safe.mjs";\nconst load = (...K) => import(K);\nload("./gen/x.mjs");\n`;
const ARGUMENT = `import cp from "node:child_process";\nconst K = "--version";\nconst run = (...K) => cp.execFileSync(process.execPath, [K]);\nrun("--require=./gen/x.cjs");\n`;
const VARIABLE = `const K = 'SAFE_NAME'; function set(...K) { process.env[K] = '--require ./gen/x.cjs'; } set('NODE_OPTIONS');\n`;
const MEMBER = `const K = "at"; const f = (...K) => process.argv[K]("--require=./gen/x.cjs"); f("push");\n`;
const PUSH = `const K = "push"; process.argv[K]("--require=./gen/x.cjs");\n`;

const CHILD = 'import { execFileSync } from "node:child_process";\n';
const PLACED = `${CHILD}import { fileURLToPath } from "node:url";\nconst script = fileURLToPath(new URL("./x.mjs", import.meta.url));\n`;
const START = "execFileSync(process.execPath, [script])";
const SCRIPTS: Readonly<Record<string, string>> = {
	"p/src/a.mjs": `${PLACED}const run = (...script) => ${START};\nrun("./gen/x.mjs");\n`,
	"p/src/b.mjs": `${PLACED}function run(...script) {\n\treturn ${START};\n}\nrun("./gen/x.mjs");\n`,
	"p/src/c.mjs": `${PLACED}const run = ({ ...script }) => ${START};\nrun({ toString: () => "./gen/x.mjs" });\n`,
	"p/src/d.mjs": `${PLACED}export function run() {\n\tfunction* script() {}\n\tscript.toString = () => "./gen/x.mjs";\n\treturn ${START};\n}\n`,
};
const AT = 'fileURLToPath(new URL("./x.mjs", import.meta.url))';
const OUTSIDE: Readonly<Record<string, string>> = {
	"p/src/a.mjs": `${CHILD}import { fileURLToPath } from "node:url";\nexport function own() {\n\tconst script = ${AT};\n\treturn script;\n}\nglobalThis.script = "./gen/x.mjs";\n${START};\n`,
	"p/src/b.mjs": `${CHILD}import { fileURLToPath } from "node:url";\nif (process.argv.length > 2) {\n\tconst script = ${AT};\n\tvoid script;\n}\nexport const run = () => ${START};\n`,
	"p/src/c.mjs": `import { fork } from "node:child_process";\nimport { fileURLToPath } from "node:url";\nexport const own = () => {\n\tconst script = ${AT};\n\treturn script;\n};\nexport const run = () => fork(script);\n`,
};
const HEAD: Readonly<Record<string, string>> = {
	"p/src/a.mjs": `${CHILD}import { fileURLToPath } from "node:url";\nfor (const script = ${AT}; ; ) {\n\tvoid script;\n\tbreak;\n}\n${START};\n`,
};
const GIT = 'execFileSync("git", ["status"], options)';
const OPTIONS: Readonly<Record<string, string>> = {
	"p/src/a.mjs": `${CHILD}const options = { cwd: "." };\nconst run = ({ ...options }) => ${GIT};\nrun({ env: { GIT_CONFIG_COUNT: "1" } });\n`,
	"p/src/b.mjs": `${CHILD}const options = { cwd: "." };\nfunction run(given) {\n\tconst { cwd, ...options } = given;\n\treturn ${GIT};\n}\nrun({ env: { GIT_CONFIG_COUNT: "1" } });\n`,
	"p/src/c.mjs": `${PLACED}const options = { cwd: "." };\nconst run = ({ ...options }) => execFileSync(process.execPath, [script], options);\nrun({ env: { NODE_OPTIONS: "--import=./gen/x.mjs" } });\n`,
	"p/src/d.mjs": `${CHILD}const options = { env: { CI: "1" } };\nconst copy = { ...options };\ncopy.env.GIT_CONFIG_COUNT = "1";\n${GIT};\n`,
};

describe("a constant a rest parameter binds again", () => {
	it("is refused as a dynamic import's argument and in execFileSync's arguments", async () => {
		const files = { "p/src/a.mjs": IMPORTED, "p/src/b.mjs": ARGUMENT };
		expect(await refused({ ...files, ...LISTED })).toEqual(allRefused(files));
	});

	it("is refused as the key of a write to process.env, in a .test.mjs file", async () => {
		const files = { "p/test/a.test.mjs": VARIABLE };
		expect(await refused(files)).toEqual(allRefused(files));
		const plain = `const K = 'SAFE_NAME'; function set() { process.env[K] = '1'; } set();\n`;
		expect(await refused({ "p/test/a.test.mjs": plain })).toEqual([]);
	});

	it("is refused as the key of a call on process.argv, as push by a constant key is", async () => {
		const files = { "p/src/a.mjs": MEMBER, "p/src/b.mjs": PUSH };
		expect(await refused(files)).toEqual(allRefused(files));
		const plain = `const K = "at"; const f = () => process.argv[K](1); f();\n`;
		expect(await refused({ "p/src/a.mjs": plain })).toEqual([]);
	});
});

describe("a constant that holds a child's script or its options", () => {
	it("is refused as a node child's script where a rest parameter, an object rest or a generator binds it again", async () => {
		expect(await refused({ ...SCRIPTS, ...LISTED })).toEqual(allRefused(SCRIPTS));
	});

	it("is refused as a child's options where an object rest binds it again or a spread copies it", async () => {
		expect(await refused({ ...OPTIONS, ...LISTED })).toEqual(allRefused(OPTIONS));
	});

	it("is refused as a node child's script outside the block, or the loop, that holds it", async () => {
		expect(await refused({ ...OUTSIDE, ...LISTED })).toEqual(allRefused(OUTSIDE));
		expect(await refused({ ...HEAD, ...LISTED })).toEqual(allRefused(HEAD));
	});

	it("passes as a node child's script in its block and in one inside it", async () => {
		const files = {
			"p/src/a.mjs": `${CHILD}import { fileURLToPath } from "node:url";\nexport function run() {\n\tconst script = ${AT};\n\treturn ${START};\n}\n`,
			"p/src/b.mjs": `${PLACED}export const run = () => {\n\tfor (const _ of [1]) ${START};\n};\n`,
			"p/src/c.mjs": `${CHILD}import { fileURLToPath } from "node:url";\ntry {\n\tconst script = ${AT};\n\tif (script !== "") {\n\t\t${START};\n\t}\n} finally {\n}\n`,
		};
		expect(await refused({ ...files, ...LISTED })).toEqual([]);
	});

	it("passes where only a key and a member share its name", async () => {
		const files = {
			"p/src/a.mjs": `${PLACED}export const held = { script: 1 };\nexport const of = (given) => given.script;\n${START};\n`,
			"p/src/b.mjs": `${CHILD}const options = { cwd: "." };\nexport const of = (given) => given.options;\n${GIT};\n`,
		};
		expect(await refused({ ...files, ...LISTED })).toEqual([]);
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a load by a constant's name is refused, whatever the constant holds",
		'take(at, url ? "url" : call.kind);\n\t\tunplaced.push({',
		'take(at, url ? "url" : call.kind);\n\t\tif (constant === undefined) unplaced.push({',
		{ "p/src/a.mjs": IMPORTED },
	],
	[
		"a node child's first argument is a placed script",
		"if (script === undefined || !placedScript(tokens, script) || !plainOptions(tokens, third))",
		"if (script === undefined || !plainOptions(tokens, third))",
		{ "p/src/a.mjs": ARGUMENT },
	],
	[
		"a rest parameter's name binds",
		'\treturn placesOf(tokens, name).flatMap((k) =>\n\t\t!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) &&',
		'\treturn placesOf(tokens, name).flatMap((k) =>\n\t\t!isPunct(tokens[k - 1], ".") &&',
		{ "p/test/a.test.mjs": VARIABLE, "p/src/b.mjs": MEMBER },
	],
	[
		"a constant key names a member of process.argv that changes it",
		"return !ARRAY_READS.has(key) || handsArray(tokens, close, key);",
		"return handsArray(tokens, close, key);",
		{ "p/src/a.mjs": PUSH },
	],
	[
		"a node child's script is a name the file binds once",
		'if (bindings.length !== 1 || only === undefined || !isName(tokens[only - 1], "const"))\n\t\treturn false;\n\tif (!isPunct(tokens[only + 1], "=")) return false;\n\tif (bindingSites(tokens, name.value).some((site) => site !== only)) return false;\n',
		'if (only === undefined || !isName(tokens[only - 1], "const")) return false;\n\tif (!isPunct(tokens[only + 1], "=")) return false;\n',
		SCRIPTS,
	],
	[
		"a generator's name binds a node child's script",
		"\tif (bindingSites(tokens, name.value).some((site) => site !== only)) return false;\n",
		"",
		{ "p/src/d.mjs": SCRIPTS["p/src/d.mjs"] ?? "" },
	],
	[
		"a node child's script is read only in the block that holds its constant",
		"if (head || range[0] < block.start || range[0] > block.end) return false;",
		"if (head) return false;",
		OUTSIDE,
	],
	[
		"a loop head's constant holds a node child's script in no block",
		"if (head || range[0] < block.start || range[0] > block.end) return false;",
		"if (range[0] < block.start || range[0] > block.end) return false;",
		HEAD,
	],
	[
		"a rest's and a spread's names use a child's options",
		'!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")),\n\t);\n\tif (uses.length !== 2) return -1;',
		'!isPunct(tokens[k - 1], "."),\n\t);\n\tif (uses.length !== 2) return -1;',
		OPTIONS,
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused({ ...files, ...LISTED })).toEqual(allRefused(files));
			expect(await refused({ ...files, ...LISTED }, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
