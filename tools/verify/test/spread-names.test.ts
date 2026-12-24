import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { moduleOptions, type ScannedModule, scanModule } from "../lib/imports.ts";
import { gateRefusals } from "./gate-run.ts";
import { allRefused, importsCopy, moduleRefusals } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// A name after a spread's dots ([...eval(x)]), which is a name of its own and no other value's
// member: a module reads the same with the dots and without them.
const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const MODULE = 'const Module = require("node:module");\n';
const CREATE = 'import { createRequire } from "node:module";\n';
const CHILD =
	'import { execFileSync } from "node:child_process";\nimport * as child from "node:child_process";\nimport { fileURLToPath } from "node:url";\n';
const VI = 'import { vi } from "vitest";\n';
const SCRIPT = "[fileURLToPath(new URL('./x.mjs', import.meta.url))]";

// The values each kind of module spreads: the lines before it, the value, what it is spread into,
// and what the scanner reads: each load, then each use it can't place.
type Row = readonly [string, string, "[]" | "{}" | "()", string];
const ROWS: Readonly<Record<string, readonly Row[]>> = {
	"a.cjs": [
		["", 'require("./gen/x.cjs")', "[]", "require ./gen/x.cjs"],
		["", "require(name)", "[]", "require:computed"],
		["", 'module.require("./gen/x.cjs")', "[]", "require ./gen/x.cjs"],
		["", "module.require(name)", "[]", "require:computed"],
		["", 'require.main.require("./gen/x.cjs")', "[]", "require ./gen/x.cjs, require:other-base"],
		[
			"",
			'process.mainModule.require("./gen/x.cjs")',
			"[]",
			"require ./gen/x.cjs, require:other-base",
		],
		["", 'process.dlopen(m, "./gen/x.node")', "[]", "dlopen:unread"],
		[
			MODULE,
			'Module._load("./gen/x.cjs")',
			"[]",
			"require node:module, Module:unread, _load:unread",
		],
		[MODULE, "Module", "{}", "require node:module, Module:unread, module:unread"],
		[
			"",
			'(() => { with (o) { return require("./gen/x.cjs"); } })()',
			"{}",
			"require ./gen/x.cjs, with:unread",
		],
	],
	"a.mjs": [
		["", 'import("./gen/x.mjs")', "()", "dynamic ./gen/x.mjs"],
		["", "import(name)", "()", "dynamic:computed"],
		["", "(await import(name)).x", "[]", "dynamic:computed"],
		["", "import.meta.resolve(name)", "[]", "resolve:computed"],
		["", "import.meta.glob(name)", "{}", "glob:unread"],
		["", 'import.meta.glob("./gen/*.mjs")', "{}", "glob ./gen/*.mjs"],
		["", 'eval("1")', "[]", "eval:unread"],
		["", 'Function("return 1")()', "[]", "Function:unread"],
		["", 'new Function("return 1")()', "[]", "Function:unread"],
		["", 'globalThis.eval("1")', "[]", "globalThis:unread"],
		["", 'globalThis["ev" + "al"]("1")', "[]", "globalThis:unread"],
		["", "globalThis", "{}", "globalThis:unread"],
		["", 'process.binding("fs")', "[]", "binding:unread"],
		["", 'process.getBuiltinModule("module")', "{}", "module:unread"],
		["", "process.getBuiltinModule(name)", "{}", "[computed]:unread"],
		[CREATE, 'createRequire(import.meta.url)("./gen/x.cjs")', "[]", "create-require ./gen/x.cjs"],
		[
			`${CREATE}const load = createRequire(import.meta.url);\n`,
			'load("./gen/x.cjs")',
			"[]",
			"create-require ./gen/x.cjs",
		],
		['import * as mod from "node:module";\n', "mod", "{}", "mod:unread, module:unread"],
		[
			'import vm from "node:vm";\n',
			'vm.runInThisContext("1")',
			"[]",
			"vm:unread, runInThisContext:unread",
		],
		['import { runInThisContext } from "node:vm";\n', 'runInThisContext("1")', "[]", "vm:unread"],
		["", 'Reflect.get(globalThis, "ev" + "al")("1")', "[]", "globalThis:unread"],
		["", 'o.constructor.constructor("return 1")()', "[]", "constructor:unread, constructor:unread"],
		["", '(() => 0).constructor("return 1")()', "[]", "constructor:unread"],
		[
			'import { Worker } from "node:worker_threads";\n',
			"new Worker(name)",
			"[]",
			"worker:computed",
		],
		[
			'import { registerHooks } from "node:module";\n',
			"registerHooks(h)",
			"{}",
			"registerHooks:unread",
		],
	],
	"a.ts": [
		[CHILD, `execFileSync("sh", ${SCRIPT})`, "[]", "url ./x.mjs, execFileSync:unread"],
		[CHILD, `child.execFileSync("sh", ${SCRIPT})`, "[]", "url ./x.mjs, execFileSync:unread"],
		[CHILD, "execFileSync(process.execPath, [name])", "[]", "execFileSync:unread"],
		[CHILD, "execFileSync", "[]", "execFileSync:unread"],
		[CHILD, "child", "{}", "child:unread, child_process:unread"],
		[VI, "vi.importActual(name)", "{}", "mock:computed"],
		[VI, 'vi.importActual("./gen/x.ts")', "{}", "mock ./gen/x.ts"],
	],
};

// A module that exports a list of the value, or the value spread.
function moduleOf(file: string, [lead, value, into]: Row, spread: boolean): string {
	const target = file.endsWith(".cjs") ? "exports.v" : "export const v";
	const held = { "[]": `[...${value}]`, "{}": `{...${value}}`, "()": `Math.max(...${value})` };
	return `${lead}${target} = ${spread ? held[into] : `[${value}]`};\n`;
}

// Everything the scanner says of a module but each use's own text.
const said = (read: ScannedModule): unknown =>
	JSON.parse(
		JSON.stringify(read, (key, value: unknown) =>
			key === "tokens"
				? undefined
				: value instanceof Set || value instanceof Map
					? [...value]
					: value,
		),
	);

function reads({ literals, unplaced }: ScannedModule): string {
	const loads = literals.filter(({ kind }) => kind !== "static" && kind !== "other");
	return [
		...loads.map(({ kind, value }) => `${kind} ${value}`),
		...unplaced.map(({ call, why }) => `${call}:${why}`),
	].join(", ");
}

// The row of each value given, as a module of its own by its place in the list.
const spreads = (file: string, ...values: readonly string[]): Record<string, string> =>
	Object.fromEntries(
		values.map((value, at) => {
			const row = ROWS[file]?.find(([, own]) => own === value);
			if (row === undefined) throw new Error(`no row spreads ${value}`);
			return [`packages/a/src/${at}${file.slice(1)}`, moduleOf(file, row, true)];
		}),
	);

const REFUSED = {
	...spreads("a.mjs", 'eval("1")', 'Function("return 1")()'),
	...spreads(
		"a.ts",
		`execFileSync("sh", ${SCRIPT})`,
		`child.execFileSync("sh", ${SCRIPT})`,
		"execFileSync",
	),
};
const REQUIRES = spreads("a.cjs", 'require("./gen/x.cjs")', 'module.require("./gen/x.cjs")');
const LOADED = {
	"packages/a/src/x.mjs": "export const x = 1;\n",
	"packages/a/src/gen/x.cjs": "module.exports = [];\n",
};

// Words that are operators in other places, called or read as values after a spread's dots: the kinds
// of module each is written in, and its text, with @v for an export's name. Each hands the global
// object to a function or runs a text as code.
const CODE = '["constructor"]("return 1")()';
const WORDS: readonly (readonly [string, string])[] = [
	["mts cts", "function of(g) {}\nfor (const x of [{ ...of(globalThis as any).fetch }]) ;\n"],
	[
		"mts cts",
		"function of(g) {}\nfor (const x of [{ ...of(globalThis satisfies object).fetch }]) ;\n",
	],
	["mts", "function of(g) {}\nfor (var z = { ...of(globalThis as any).fetch };;) break;\n"],
	[
		"mts",
		"function of(g) {}\nfor (const x of [function () { return { ...of(globalThis as any).fetch }; }]) x();\n",
	],
	["cts", "function yield(g) {}\n@v = { ...yield(globalThis as any).fetch };\n"],
	["cts", "function yield(g) {}\n@v = { ...yield(globalThis satisfies object).fetch };\n"],
	["cts", "function await(g) {}\n@v = { ...await(globalThis as any).fetch };\n"],
	["cts", "function await(g) {}\n@v = { ...await(globalThis satisfies object).fetch };\n"],
	["cjs cts", `function yield() {}\n@v = { ...yield${CODE} };\n`],
	["cjs cts", `function await() {}\n@v = { ...await${CODE} };\n`],
];

// The same words as operators, and other values after a spread's dots.
const OPERATORS: readonly (readonly [string, string])[] = [
	["mts", "export async function f(a: any) { return [...await (a as any).list]; }\n"],
	["mts", "export async function f(a: any) { return { ...await [a][0] }; }\n"],
	["mts", "export const f = async (a: any) => [...await /x/g[Symbol.matchAll](a)];\n"],
	["mts", "export const f = (a: any) => [...typeof (a)];\n"],
	["cts", "function* g(a: any) { return [...yield (a).b]; }\nexports.g = g;\n"],
	["cjs", "function* g(a) { f(...yield (a)); }\nfunction f() {}\nexports.g = g;\n"],
	["mjs", 'for (const k of ["constructor", "x"]) String(k);\n'],
	["mjs", "const of = (a) => a;\nexport const v = [...of([1])];\n"],
	["mjs", "const a = [4];\nexport const v = [...a.map((x) => x / 2 / 1)];\n"],
];

const wordModules = (rows: readonly (readonly [string, string])[]): Record<string, string> =>
	Object.fromEntries(
		rows
			.flatMap(([kinds, text]) => kinds.split(" ").map((kind) => [kind, text] as const))
			.map(([kind, text], at) => [
				`p/src/${String(at).padStart(2, "0")}.${kind}`,
				text.replace("@v", kind.startsWith("c") ? "exports.v" : "export const v"),
			]),
	);

describe("a name after a spread's dots", () => {
	it("reads as it does without them, whatever it names", () => {
		for (const [file, rows] of Object.entries(ROWS)) {
			for (const row of rows) {
				const [plain, spread] = [false, true].map((dots) =>
					scanModule(moduleOf(file, row, dots), moduleOptions(file)),
				);
				if (plain === undefined || spread === undefined) throw new Error("two readings");
				expect([row[1], reads(spread)]).toEqual([row[1], row[3]]);
				expect([row[1], said(spread)]).toEqual([row[1], said(plain)]);
			}
		}
	});

	it("is refused by the gate where it runs code or starts a child, and passed as a plain require of a listed file", async () => {
		const files = { ...REFUSED, ...REQUIRES, ...LOADED };
		const refused = Object.keys(REFUSED).map((file) => `${file} (unsupported)`);
		expect(await gateRefusals(repos, files)).toEqual(refused.sort());
	}, 120_000);

	it("mutation: read as a member's, it runs code and starts a child unseen, and a plain require is refused", async () => {
		const files = { ...REFUSED, ...REQUIRES, ...LOADED };
		expect(await moduleRefusals(repos, files)).toEqual(allRefused(REFUSED));
		const copy = importsCopy(
			copies,
			'const memberDot = (tokens: readonly Token[], at: number): boolean =>\n\tisPunct(tokens[at], ".") && !isPunct(tokens[at - 1], ".");',
			'const memberDot = (tokens: readonly Token[], at: number): boolean =>\n\tisPunct(tokens[at], ".");',
		);
		expect(await moduleRefusals(repos, files, copy)).toEqual(allRefused(REQUIRES));
	}, 120_000);

	it("is a value where it is called or read as an operator's name, and an operator where a value follows", async () => {
		const files = wordModules(WORDS);
		expect(await moduleRefusals(repos, files)).toEqual(allRefused(files));
		expect(await moduleRefusals(repos, wordModules(OPERATORS))).toEqual([]);
	}, 120_000);

	it("mutation: read as an operator there too, each of those values is unseen", async () => {
		const copy = importsCopy(
			copies,
			"at: number, slash = false): boolean {",
			"at: number, slash = true): boolean {",
		);
		expect(await moduleRefusals(repos, wordModules(WORDS), copy)).toEqual([]);
	}, 120_000);
});
