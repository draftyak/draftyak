import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOCK_ALONE, scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";
import type { LibraryChange } from "./temp-repo.ts";

// A file's own process, eval, Function or global object: a name it declares or takes as a parameter
// is its own in that declaration's block alone. A type, an ambient declaration, an import of a type, a
// name an export clause gives and an expression's own name leave every other use the real one's, and a
// write of a name the file doesn't declare replaces the real one for every module.

let copies = "";
let oneReading: Scanner;
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
	oneReading = scannerCopy(copies, BLOCK_ALONE.from, BLOCK_ALONE.to);
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Each name with a use that is refused where the name is the real one, and the real one by another
// path.
const NAMES = [
	["process", 'process.env.NODE_OPTIONS = "--import=./gen/x.mjs";', "globalThis.process"],
	["Function", 'Function("return 1")();', "globalThis.Function"],
	["globalThis", 'globalThis.eval("1");', "global"],
] as const;

// Each form for each name, with NAME, USE and REAL filled in: a form without a USE stands before one
// and after one.
const each = (...forms: readonly string[]): string[] =>
	forms
		.flatMap((form) => (form.includes("USE") ? [form] : [`${form}\nUSE`, `USE\n${form}`]))
		.flatMap((form) => alone(form));
const alone = (...forms: readonly string[]): string[] =>
	forms.flatMap((form) =>
		NAMES.map(([name, use, real]) =>
			form.replaceAll("USE", use).replaceAll("REAL", real).replaceAll("NAME", name),
		),
	);

const WRITES = alone(
	"NAME = 1 as any;",
	"NAME ??= undefined as any;",
	"NAME++;",
	"--NAME;",
	"[NAME] = [1] as any;",
	"({ NAME } = {} as any);",
	"({ a: [NAME = 2] } = { a: [] } as any);",
	"for (NAME of [1] as any[]);",
	"for (NAME in {});",
	"if (Date.now() < 0) NAME = 1 as any;",
	"export function f() { const NAME: any = 1; return NAME; }\nNAME = 1 as any;",
);
// In a member named class, which holds no fields.
const CLASS_KEYS = alone(
	"export const o = { class: () => { NAME = 1 as any; } };",
	"export const o = { class() { NAME = 1 as any; } };",
);
const SPREAD = alone("NAME = { ...NAME, a: 1 } as any;");
const AWAITED = alone("for await (NAME of [1] as any[]) { USE }");
const AWAITED_PATTERN = alone("for await ([NAME] of [[1]] as any[]) { USE }");

const TYPES = each("type NAME = 1;", "interface NAME {}");
const AMBIENT = each(
	"declare let NAME: any;",
	"declare const NAME: any;",
	"declare var NAME: any;",
);
const EXPORTED = each("const q = 1;\nexport { q as NAME };");
const TYPE_IMPORTS = each(
	'import { type join as NAME } from "node:path";',
	'import type { join as NAME } from "node:path";',
	'import type * as NAME from "node:path";',
	'import type NAME from "node:path";',
);
const FUNCTIONS = each(
	"const f = function NAME() {};",
	"void async function NAME() {};",
	"declare function NAME(): void;",
);
const CLASSES = each("const f = class NAME {};", "declare class NAME {}");
const NAMED = "USE\nexport { NAME };";

// The real one under its own name: what binds it is refused, or a use of it is.
const REAL = each(
	"const NAME = REAL;",
	"let NAME: any = REAL as any;",
	"const NAME = (REAL);",
	'const NAME = (globalThis as any)["NAME"];',
	"const [NAME] = [REAL];",
	"const { a: NAME } = { a: REAL };",
	"let NAME: any;\nNAME = REAL;",
	"for (const NAME of [REAL]) { USE }",
	"export const f = (NAME: any = REAL) => { USE };",
);
const SELF = each("const NAME = NAME;");
const HELD = [
	'const window = (globalThis as any).window;\nwindow.eval("1");',
	'export const { eval: held } = globalThis as any;\nheld("1");',
];
const LATER_SELF = each("const a = 1, NAME = NAME;", "const a = 1, NAME: any = (NAME);");
const LATER_HELD = ['const a = 1, window = (globalThis as any).window;\nwindow.eval("1");'];

// Bindings of another block, and the words that bind at the end of the line above.
const PARAMETERS = each(
	"const g = (NAME: any) => 1\nUSE",
	"function f(NAME: any) { return NAME; }\nUSE",
	"try {} catch (NAME) {}\nUSE",
	"class K { m(NAME: any) {} }\nUSE",
);
const LONE = each("const g = NAME => 1\nUSE");
const LOOPS = each(
	"for (const NAME of [] as any[]) void 0;\nUSE",
	"for (const NAME of [] as any[]) { void 0; }\nUSE",
	"for (let NAME = 0; NAME < 1; NAME++) void 0;\nUSE",
);
const DO_LOOPS = each("for (const NAME of [] as any[]) do { x(NAME); } while (y)\nUSE");
const BLOCKS = each(
	"l: { const NAME = 1; void NAME; }\nUSE",
	"void 0\n{ const NAME = 1; void NAME; }\nUSE",
	"switch (2) { case 1: { const NAME = 1; void NAME; } default: USE }",
	"try {} catch { const NAME = 1; void NAME; }\nUSE",
	"class K { NAME = 1; }\nUSE",
	"class K { static { const NAME: any = 1; void NAME; } }\nUSE",
	"namespace N { const NAME: any = 1; void NAME; }\nUSE",
);
const WORDS = each(
	...["const", "let", "var", "using"].map((word) => `const o: any = {};\nvoid o.${word}\nUSE`),
);
const AMBIENT_WORD = ['const o: any = {};\nvoid o.declare\nglobalThis.eval("1");'];

// A parameter's name in a type alone, and an arrow that ends before the use.
const LINES = each("const g = (NAME: any) => 1\n!USE", "const g = (NAME: any) => 1\n~USE");
const RETURNED = each(
	"class K { m(): (NAME: any) => void { USE } }",
	"function f(): (NAME: any) => void { USE }",
);
const given = (form: string): string[] => [
	form.replace("NAME", "process").replace("USE", 'process.binding("spawn_sync")'),
	form.replace("NAME", "Function").replace("USE", 'Function("return 1")'),
	form.replace("NAME", "globalThis").replace("USE", 'globalThis.eval("1")'),
];
const ANNOTATED = given("const f: (NAME: any) => void = USE;");
const ARGUED = given("run<(NAME: any) => void>(USE);");
const BRANCHED = given("const f = x ? (NAME: any) => 1 : USE;");
// The name of what an arrow gives, right before the arrow.
const RESULTS = [
	...given("export const f = (): NAME => USE;"),
	...given("export const f = (): typeof NAME => USE;"),
	...given("export const f = (a: any): a is NAME => USE;"),
];
const DEFAULTED = given("const f = <A, NAME = any>(a: A) => USE;");
const ARGUMENTS = given("export const f = (a: Held<string, NAME, 1>) => USE;");
const CALLED = each("run(NAME)\n{\n\tUSE\n}", "class K extends run(NAME) { static { USE } }");
// A call in a class's head, whose callee holds braces of its own.
const HEAD_CALLS = each(
	"class K extends { a: run }.a(NAME) { static { USE } }",
	"class K extends { a: run }(NAME) { static { USE } }",
	"class K extends class {}.bind(NAME) { static { USE } }",
);
const HEAD_VALUES = given('class K extends { a: run }["a"](USE) {}');
const HEADED = each(
	"if (NAME) { USE }",
	"while (NAME) { USE }",
	"switch (NAME) { default: USE }",
	"for ([NAME] of [[1]] as any[]) { USE }",
);
const LOOPED = each("for (NAME of [1] as any[]) { USE }");
const OBJECT = [
	'export function f(process: any) { globalThis.process.env.NODE_OPTIONS = "x"; return process; }',
	'export const f = (process: any) => [process, globalThis.process.binding("spawn_sync")];',
];

// The file's own, whatever is done with it.
const OWN = alone(
	"export function f(NAME: any) { USE }",
	"export const f = (NAME: any): void => { USE };",
	"export const f = async (...NAME: any[]) => { USE };",
	"export const f = ({ NAME }: any) => { USE };",
	"export const f = ({ child: NAME }: any) => { USE };",
	"export const f = ([NAME, now]: any) => { USE };",
	"export const f = (NAME: any = { env: {} }) => { USE };",
	"export const f = (a: Map<string, any>, NAME: any) => { USE };",
	"class K { m(NAME: any): void { USE } }\nvoid K;",
	"export const o = { m(NAME: any) { USE } };",
	"export function f() { const NAME: any = { env: {} }; USE }",
	"export function f(make: any) { const NAME = make(); USE }",
	"export function f(make: any) { let NAME: any; NAME = make(); USE }",
	"export function f(all: any) { const { a, NAME: _, b: NAME } = all; USE }",
	"for (const NAME of [{ env: {} }] as any[]) { USE }",
	"for (const NAME of [{ env: {} }] as any[]) USE",
	"try { void 0; } catch (NAME: any) { USE }",
	"let NAME: any = { env: {} };\nNAME++;\nUSE",
	"function NAME(): any {}\nUSE",
	"export const f = function NAME(): any { USE };",
	"export default class NAME {}\nUSE",
);
const NESTED = alone(
	"for (const NAME of [] as any[]) if (NAME) { USE }",
	"for (const NAME of [] as any[]) for (const x of y) { USE }",
	"for (const NAME of [] as any[]) for await (const x of y) { USE }",
);
const DECLARATORS = alone(
	"const a = 1, NAME: any = { env: {} };\nUSE",
	"const a = new Map<string, number>(), NAME = held();\nUSE",
);
const COMPARED = [
	"export function f(a: unknown, process: any): boolean {\n\tconst b = process !== null;\n\treturn b || process.x;\n}\n",
];
const TYPED = [
	'export const f = (process: any): Record<string, () => void> => { process.env.NODE_OPTIONS = "x"; };\n',
	'export const f = (process: any): Record<string, () => void> => process.binding("x");\n',
];
// Names that write nothing.
const UNWRITTEN = [
	"export class K { process = 1; static window = 2; readonly globalThis = 3; declare eval: any; }\n",
	"export const o = { process: 1, window: 2, Function: 3 };\no.process = 2;\n",
	"type process = 1;\ntype window = 2;\ntype Function = 3;\n",
	'export const at = <X window="1" process={1} />;\n',
	'import { window } from "./b.ts";\nexport const f = () => [window];\n',
	"let w: any;\n({ window: w = 1 } = o);\n",
	"export function f(claim: any) { const { id, window } = claim; return { id, window }; }\n",
	"for (let window = 0; window < 3; window++) void 0;\n",
];

const fileOf = (text: string): string => (text.includes("<X ") ? "a.tsx" : "a.mts");
const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, fileOf(text), scanner).length > 0);

const REFUSED: readonly (readonly [string, readonly string[]])[] = [
	[
		"a write of a name the file doesn't declare",
		[...WRITES, ...SPREAD, ...AWAITED, ...AWAITED_PATTERN, ...CLASS_KEYS],
	],
	["a use beside a type or an ambient declaration", [...TYPES, ...AMBIENT]],
	["a use beside an import of a type or an export clause", [...TYPE_IMPORTS, ...EXPORTED]],
	["a use beside an expression's own name", [...FUNCTIONS, ...CLASSES, ...alone(NAMED)]],
	["a name bound to the real one", [...REAL, ...SELF, ...HELD, ...LATER_SELF, ...LATER_HELD]],
	[
		"a use after another block's binding",
		[...PARAMETERS, ...LONE, ...LOOPS, ...DO_LOOPS, ...BLOCKS],
	],
	["a use below a member named by a word that declares", [...WORDS, ...AMBIENT_WORD]],
	["a use after an arrow's end", [...LINES, ...RETURNED, ...ANNOTATED, ...ARGUED, ...BRANCHED]],
	["a use beside a type parameter or argument", [...DEFAULTED, ...ARGUMENTS]],
	["a use in an arrow that gives a type of that name", RESULTS],
	["a use after a call or in a statement's block", [...CALLED, ...HEADED, ...LOOPED]],
	["a use in or after a call in a class's head", [...HEAD_CALLS, ...HEAD_VALUES]],
	["the global object's process beside a process of the file's own", OBJECT],
];
const PASSED: readonly (readonly [string, readonly string[]])[] = [
	["a name the file binds, in its block", [...OWN, ...NESTED, ...DECLARATORS]],
	["a parameter before a comparison or with a longer type after it", [...COMPARED, ...TYPED]],
	["a field, a key, a type, an attribute, an import and a pattern's key", UNWRITTEN],
];

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, the texts passed that the copy refuses, and what else the copy leaves out, as another
// rule refuses the same texts.
const UNTYPED: LibraryChange = {
	file: BLOCK_ALONE.file,
	from: "\tif (typeName(tokens, at)) return null;\n\tif (arrowAt(tokens, at + 1))",
	to: "\tif (arrowAt(tokens, at + 1))",
};
type Rule = readonly [
	...(readonly [string, string, string, readonly string[], readonly string[]]),
	...LibraryChange[],
];
const RULES: readonly Rule[] = [
	[
		"a write is refused",
		"\t\t...globalWrites(text, tokens, names),\n",
		"",
		WRITES.filter((text) => text.includes("Function")),
		[],
	],
	[
		"a type binds nothing",
		'["const", "let", "var", "using"];\n\tif (words',
		'["const", "let", "var", "using", "type", "interface"];\n\tif (words',
		TYPES,
		[],
	],
	[
		"an ambient declaration binds nothing",
		'if (isName(tokens[word - 1], "declare")) return null;',
		"",
		AMBIENT,
		[],
	],
	[
		"an import of a type binds no value",
		"importedName(tokens, k)?.type === false",
		"importedName(tokens, k) !== null",
		[
			'import { type join as globalThis } from "node:path";\nglobalThis.eval("1");',
			'import type * as globalThis from "node:path";\nglobalThis.eval("1");',
			'import type globalThis from "node:path";\nglobalThis.eval("1");',
		],
		[],
	],
	[
		"a function expression's name holds in it alone",
		"return stands && body !== null ? blockOf(tokens, at) : body;",
		"return blockOf(tokens, at);",
		FUNCTIONS,
		[],
	],
	[
		"a class expression's name isn't the block's",
		'if (isName(lead, "class")) return stands ? blockOf(tokens, at) : null;',
		'if (isName(lead, "class")) return blockOf(tokens, at);',
		CLASSES,
		[],
	],
	[
		"a value that starts with a global name is no value of the file's own",
		"if (block === null || GLOBAL_NAMES.has(valueName(tokens, b))) continue;",
		"if (block === null) continue;",
		LATER_SELF.filter((text) => text.includes("Function")),
		[],
	],
	[
		"nor is it process's or the global object's",
		"GLOBAL_NAMES.has(valueName(tokens, at)) ? [] : (ownName(tokens, at)?.scope ?? []),",
		"ownName(tokens, at)?.scope ?? [],",
		LATER_SELF.filter((text) => !text.includes("Function")),
		[],
	],
	[
		"such a value may stand in parentheses",
		'while (isPunct(tokens[first], "(")) first++;',
		"",
		LATER_SELF.filter((text) => text.includes("= (")),
		[],
	],
	[
		"a parameter holds in its function",
		'if (isPunct(tokens[open], "(")) return parameterBlock(tokens, open);',
		'if (isPunct(tokens[open], "(")) return parameterBlock(tokens, open) && blockOf(tokens, at);',
		PARAMETERS.slice(0, 9),
		[],
	],
	[
		"an arrow's one parameter holds in the arrow",
		"if (arrowAt(tokens, at + 1)) return { start: at, end: arrowEnd(tokens, at + 3) };",
		"if (arrowAt(tokens, at + 1)) return blockOf(tokens, at);",
		LONE,
		[],
	],
	["what an arrow gives is no parameter", UNTYPED.from, UNTYPED.to, RESULTS, []],
	[
		"a loop's name holds in the loop",
		"return { start: open, end: loopEnd(tokens, argumentsOf(tokens, open).close) };",
		"return blockOf(tokens, word);",
		LOOPS,
		[],
	],
	[
		"a loop goes on past the heads of the statements in it",
		'const head = tokens[at]?.type === "name" && STATEMENT_HEADS.has(tokens[at]?.value ?? "");',
		"const head = false;",
		[],
		NESTED,
	],
	[
		"a word that declares stands on the name's line",
		'const words = tokens[target]?.line === true ? [] : ["const", "let", "var", "using"];',
		'const words = ["const", "let", "var", "using"];',
		WORDS,
		[],
	],
	[
		"a declare stands on the name's line",
		'if (isName(tokens[at - 1], "declare") && isPunct(tokens[at + 1], "{")) return false;',
		'if (isName(tokens[at - 1], "declare")) return false;',
		AMBIENT_WORD,
		[],
	],
	[
		"a line no value goes on with ends an arrow",
		'if (isPunct(token, "{") || breaksLine(tokens, k)) return k - 1;',
		'if (isPunct(token, "{")) return k - 1;',
		LINES,
		[],
	],
	[
		"a body ends a function type",
		'if (isPunct(token, "{") || breaksLine(tokens, k)) return k - 1;',
		"if (breaksLine(tokens, k)) return k - 1;",
		RETURNED,
		[],
		UNTYPED,
	],
	[
		"an = ends a function type",
		"if (equals && !statement && !arrowAt(tokens, k)) return k - 1;",
		"",
		ANNOTATED,
		[],
		UNTYPED,
	],
	[
		"a > of type arguments ends a function type",
		"if (pair >= 0 && pair < from) return k - 1;",
		"",
		ARGUED,
		[],
	],
	[
		"a conditional's : ends an arrow",
		'else if (isPunct(token, ":") && !returnLists(tokens).has(k - 1) && asked-- === 0) return k - 1;',
		"",
		BRANCHED,
		[],
	],
	[
		"a type parameter's default is no declarator",
		"return angled(tokens, declared.word, target) ? -1 : declared.word;",
		"return declared.word;",
		DEFAULTED,
		[],
	],
	[
		"a type argument is no parameter",
		"if (angled(tokens, open + 1, inner)) return false;",
		"",
		ARGUMENTS,
		[],
		UNTYPED,
	],
	[
		"a block below a call is no body",
		"if (!body || !(typed || functionLed(tokens, open) || headed(tokens, open))) return null;",
		"if (!body) return null;",
		CALLED,
		[],
	],
	[
		"nor is a class's body below a call in its head",
		'if (memberDot(tokens, callee - 1) || isPunct(tokens[callee], "}")) return false;',
		"",
		HEAD_CALLS,
		[],
	],
	[
		"a name that goes on is no parameter",
		"if (open < 0 || !standsAlone(tokens, at) || !placedIn(tokens, open, target)) return null;",
		"if (open < 0 || !placedIn(tokens, open, target)) return null;",
		HEAD_VALUES,
		[],
	],
	[
		"a statement's block is no body",
		'const body = isPunct(tokens[after], "{") && !statementHead(tokens, open);',
		'const body = isPunct(tokens[after], "{");',
		HEADED,
		[],
	],
	[
		"the global object's process is the real one everywhere",
		'const local = named && !dotted && ownAt(tokens, "process", k);',
		'const local = named && ownAt(tokens, "process", k);',
		OBJECT,
		[],
	],
	[
		"a later declarator binds",
		'if (!isPunct(tokens[target - 1], ",") || !isPunct(tokens[equals], "=")) return -1;',
		"return -1;",
		[],
		DECLARATORS,
	],
	[
		"an = past a parameter's type isn't its own",
		"if (declared?.at !== last) return -1;",
		"if (declared === null) return -1;",
		[],
		COMPARED,
	],
	[
		"a return type is read to its end",
		'if (type >= 0) return arrowAt(tokens, type) || isPunct(tokens[type], "{") ? type : -1;',
		"",
		[],
		TYPED,
	],
	[
		"a class's field writes nothing",
		"if (memberStart(tokens, k)) continue;",
		"",
		[],
		UNWRITTEN.slice(0, 1),
	],
	[
		"a member named class holds no fields",
		"!memberDot(tokens, k - 1) && classStart(tokens, k)) return true;",
		"!memberDot(tokens, k - 1)) return true;",
		CLASS_KEYS,
		[],
	],
	[
		"a type's name writes nothing",
		'if (isName(tokens[k - 1], "type") && !token.line) continue;',
		"",
		[],
		UNWRITTEN.slice(2, 3),
	],
];

describe("a file's own process, eval, Function or global object", () => {
	it.each(REFUSED)("doesn't hide %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual(texts);
	});

	it.each(PASSED)("is read as its own for %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual([]);
	});

	it("is eval's in a script alone", () => {
		const held = 'function f(eval) { return eval("1"); }\nvoid f;\n';
		expect(refusals(held, "a.cjs")).toEqual([]);
		for (const text of [`${held}eval("1");\n`, "eval = 1;\n", 'eval("1");\nvar f = (eval) => 1;\n'])
			expect([text, refusals(text, "a.cjs")]).not.toEqual([text, []]);
	});
});

describe("mutations: each rule taken out lets the uses it refuses through", () => {
	for (const [label, from, to, missed, over, ...others] of RULES) {
		it(label, () => {
			const copy = scannerCopy(copies, from, to, BLOCK_ALONE, ...others);
			expect(refusedOf(missed)).toEqual(missed);
			expect(refusedOf(missed, oneReading)).toEqual(missed);
			expect(refusedOf(missed, copy)).toEqual([]);
			expect(refusedOf(over)).toEqual([]);
			expect(refusedOf(over, copy)).toEqual(over);
		});
	}
});
