import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	allRefused,
	CHILD_IMPORT,
	CHILD_REQUIRE,
	importsCopy,
	type Library,
	moduleRefusals,
} from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// The places a file binds a name again, which make a constant's value one the check can't read.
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

// A key a top-level const names, bound again where process.env is written: Node writes the key the
// call is given.
const SAFE = 'const K = "SAFE_NAME";\n';
const SET = 'process.env[K] = "--require ./gen/x.cjs";';

describe("the names a file binds again", () => {
	it("refuses a write by a key a rest parameter or an object rest binds again, in a test, a source module and a .cjs", async () => {
		const forms = {
			arrow: `${SAFE}const set = (...K) => {\n\t${SET}\n};\nset("NODE_OPTIONS");\n`,
			function: `${SAFE}function set(...K) {\n\t${SET}\n}\nset("NODE_OPTIONS");\n`,
			object: `${SAFE}const set = ({ ...K }) => {\n\t${SET}\n};\nset({ toString: () => "NODE_OPTIONS" });\n`,
			declared: `${SAFE}function set(o) {\n\tconst { ...K } = o;\n\t${SET}\n}\nset({ toString: () => "NODE_OPTIONS" });\n`,
		};
		const files: Record<string, string> = {};
		for (const [name, text] of Object.entries(forms)) {
			files[`p/test/${name}.test.ts`] = text;
			files[`p/src/${name}.ts`] = text;
			files[`p/lib/${name}.cjs`] = text;
		}
		expect(await refused(files)).toEqual(allRefused(files));
	});

	it("refuses a write by a key a generator, an enum, a namespace or a later declarator with no value binds again", async () => {
		const files = {
			"p/test/a.test.ts": `${SAFE}export function f() {\n\tfunction* K() {}\n\t${SET}\n}\n`,
			"p/test/b.test.ts": `${SAFE}export function f() {\n\tenum K {\n\t\tA = 1,\n\t}\n\t${SET}\n}\n`,
			"p/test/c.test.ts": `${SAFE}export namespace N {\n\tnamespace K {\n\t\texport const toString = () => "NODE_OPTIONS";\n\t}\n\t${SET}\n}\n`,
			"p/test/d.test.ts": `${SAFE}export namespace N {\n\tmodule K {\n\t\texport const toString = () => "NODE_OPTIONS";\n\t}\n\t${SET}\n}\n`,
			"p/test/e.test.ts": `${SAFE}export function f() {\n\tlet a = 1, K;\n\t${SET}\n\treturn a;\n}\n`,
			"p/lib/f.cjs": `${SAFE}function f() {\n\tvar a, K;\n\t${SET}\n\treturn a;\n}\nf();\n`,
			"p/test/g.test.ts": `${SAFE}export function f() {\n\tlet a: Map<string, number> = new Map(), K: string;\n\t${SET}\n\treturn a;\n}\n`,
		};
		expect(await refused(files)).toEqual(allRefused(files));
		const plain = {
			"q/test/a.test.ts": `${SAFE}process.env[K] = "1";\nlet a = 1, b = 2;\nexport { a, b };\n`,
		};
		expect(await refused(plain)).toEqual([]);
	});

	it("refuses a child's arguments a rest parameter binds again", async () => {
		const files = {
			"p/test/a.test.ts": `${CHILD_IMPORT}const args = ["status"];\nconst run = (...args) => spawnSync("git", args);\nrun("-c", "alias.x=!node ./gen/x.cjs", "x");\n`,
			"p/lib/b.cjs": `${CHILD_REQUIRE}const args = ["status"];\nfunction run(...args) {\n\treturn spawnSync("git", args);\n}\nrun("-c", "alias.x=!node ./gen/x.cjs", "x");\n`,
			"p/test/c.test.ts": `${CHILD_IMPORT}const env = { CI: "1" };\nconst run = ({ ...env }) => spawnSync("git", ["status"], { env });\nrun({ GIT_CONFIG_COUNT: "1" });\n`,
		};
		expect(await refused(files)).toEqual(allRefused(files));
	});
});

// Each rule: its text in lib/imports.ts and what replaces it in a copy, and files the real check
// refuses that the copy passes.
const RULES: readonly (readonly [string, string, string, Readonly<Record<string, string>>])[] = [
	[
		"a rest parameter's and an object rest's names bind",
		'\treturn placesOf(tokens, name).flatMap((k) =>\n\t\t!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) &&',
		'\treturn placesOf(tokens, name).flatMap((k) =>\n\t\t!isPunct(tokens[k - 1], ".") &&',
		{
			"p/test/a.test.ts": `${SAFE}const set = (...K) => {\n\t${SET}\n};\nset("NODE_OPTIONS");\n`,
			"p/src/b.ts": `${SAFE}function set(...K) {\n\t${SET}\n}\nset("NODE_OPTIONS");\n`,
			"p/lib/c.cjs": `${SAFE}const set = ({ ...K }) => {\n\t${SET}\n};\nset({ toString: () => "NODE_OPTIONS" });\n`,
		},
	],
	[
		"a rest parameter binds a child's arguments",
		'\t\t\t!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) &&\n\t\t\t!isPunct(tokens[k - 1], "#") &&\n\t\t\t(read.has(k)',
		'\t\t\t!isPunct(tokens[k - 1], ".") &&\n\t\t\t!isPunct(tokens[k - 1], "#") &&\n\t\t\t(read.has(k)',
		{
			"p/test/a.test.ts": `${CHILD_IMPORT}const args = ["status"];\nconst run = (...args) => spawnSync("git", args);\nrun("-c", "alias.x=!node ./gen/x.cjs", "x");\n`,
		},
	],
	[
		"a generator's declaration binds",
		'\tif (isPunct(before, "*") && isName(tokens[at - 2], "function")) return true;\n',
		"",
		{ "p/test/a.test.ts": `${SAFE}export function f() {\n\tfunction* K() {}\n\t${SET}\n}\n` },
	],
	[
		"an enum's declaration binds",
		'\tif (isName(before, "enum")) return true;\n',
		"",
		{
			"p/test/a.test.ts": `${SAFE}export function f() {\n\tenum K {\n\t\tA = 1,\n\t}\n\t${SET}\n}\n`,
		},
	],
	[
		"a namespace's declaration binds",
		"return space && body && !memberDot(tokens, at - 2);",
		"return space && body && false;",
		{
			"p/test/a.test.ts": `${SAFE}export namespace N {\n\tnamespace K {\n\t\texport const toString = () => "NODE_OPTIONS";\n\t}\n\t${SET}\n}\n`,
		},
	],
	[
		"a later declarator with no value binds",
		"} else if (name && !first) bare.add(at);",
		"}",
		{
			"p/test/a.test.ts": `${SAFE}export function f() {\n\tlet a = 1, K;\n\t${SET}\n\treturn a;\n}\n`,
			"p/lib/b.cjs": `${SAFE}function f() {\n\tvar a, K;\n\t${SET}\n\treturn a;\n}\nf();\n`,
		},
	],
];

describe("mutations: each rule taken out lets the rows it refuses through", () => {
	it.each(RULES)(
		"%s",
		async (_rule, from, to, files) => {
			expect(await refused(files)).toEqual(allRefused(files));
			expect(await refused(files, importsCopy(copies, from, to))).toEqual([]);
		},
		60_000,
	);
});
