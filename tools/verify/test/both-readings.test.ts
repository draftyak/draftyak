// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a sample is module text with a template.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A name is a file's own only where two readings of its form agree, in the part of the block that
// both give. What one of them alone would take for a binding, a type or a dropped value here is the
// real process or global object.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const USE = 'process["a" + "b"]()';
const LOOP_HEADS = [
	`for (; class process {} && ${USE}, false; ) {}`,
	`for (; function process() {} && ${USE}, false; ) {}`,
];
const LOOP_OBJECTS = [`for (; { a: process }.a["a" + "b"](), false; ) {}`];
const BRANCHES = [
	'const p: any = c ? <A, B>(x: any) => 1 : process;\np["a" + "b"]();',
	'const p: any = c ? new Map<string, number>() : process;\np["a" + "b"]();',
];
const ELEMENTS = [
	"export const a = <>{{ d: process }}</>;",
	"export const a = <b>{{ d: process }}</b>;",
	"export const a = <b c={{ d: process }} />;",
];
const BRACES = [
	...["class A {}", "label: {}", "enum E {}", "interface I {}", "export {}"].flatMap((block) =>
		["as", "satisfies"].map((word) => `let ${word} = 1;\n${block} ${word}\n${USE};`),
	),
	`let satisfies = 1;\ntry {} catch {} satisfies\n${USE};`,
	`let satisfies = 1;\nswitch (1) { default: {} satisfies\n${USE} }`,
];
const DECLARED = [`var as\n${USE};`, `let satisfies\n${USE};`, `var satisfies\neval("1");`];
const STARS = [`let as = 1;\n1 * as\n${USE};`, `let satisfies = 1;\n1 * satisfies\n${USE};`];
const TYPED_LATER = [
	'let a: string, { constructor: F }: any = () => {};\nF("return 1")();',
	'let a: { b: any }, { constructor: F }: any = () => {};\nF("return 1")();',
];
const VOIDS = [
	'const p = [void process.on("exit", () => {})`x`];',
	'const q = void process.on("exit", () => {}).title;',
];
const ENDS = [
	`export const f = (process) => () => {}\n-${USE};`,
	`const a = \`\${(process) => 1}\${${USE}}\`;`,
];
const COMMAS = ['let a = 1, b\nb = 0, eval("1");', 'const a = {}\nObject(a), eval("1");'];
const FIELDS = [
	`class A {\n\tclass\n\tprocess = 1\n\tstatic m() {\n\t\treturn ${USE};\n\t}\n}`,
	`class A {\n\tfunction\n\tprocess() {}\n\tstatic m() {\n\t\treturn ${USE};\n\t}\n}`,
];

const LOOPS = [
	"export function copy(from: any, to: any) {\n\tfor (const self in from) to[self] = from[self];\n}",
	"for (const process of list) if (process.alive) found = process;",
];
const DROPPED = [
	'const g = void process.on("exit", () => {}), h = 1;',
	'export const off = (f: () => void) => void process.off("exit", f);',
];
const BELOW = ["export function f(self = 1)\n{\n\treturn self;\n}"];
const RETURNS = [
	"export function f({ process = 1 }: { process?: number } = {}): number {\n\treturn process;\n}",
	"export async function process(input: string): Promise<string> {\n\treturn input;\n}\nawait process(held);",
];

const fileOf = (text: string): string => (/<b|<>/.test(text) ? "a.tsx" : "a.mts");
const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, fileOf(text), scanner).length > 0);

const REFUSED: readonly (readonly [string, readonly string[]])[] = [
	["after a loop head's ;", [...LOOP_HEADS, ...LOOP_OBJECTS]],
	["past a conditional's type arguments", BRANCHES],
	["in an element's object", ELEMENTS],
	["below a variable named as or satisfies", [...BRACES, ...DECLARED, ...STARS]],
	["taken by a pattern after a declarator with a type", TYPED_LATER],
	["whose value a member or a template after a void reads", VOIDS],
	["after an arrow's end", ENDS],
	["after a comma below a list of declarators", COMMAS],
	["below a field named class or function", FIELDS],
];
const PASSED: readonly (readonly [string, readonly string[]])[] = [
	["a loop's own name in a statement that assigns", LOOPS],
	["a value a void drops", DROPPED],
	["a parameter of a function whose body starts on the next line", BELOW],
	["a parameter before a return type", RETURNS],
];

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, and the texts passed that the copy refuses.
const RULES: readonly (readonly [string, string, string, readonly string[], readonly string[]])[] =
	[
		[
			"a name holds where both readings say",
			"end: Math.min(end, block.end) } };",
			"end: Math.max(end, block.end) } };",
			ENDS,
			[],
		],
		[
			"the block's reading binds it too",
			"if (block === null) return null;\n\tconst { start, end } = read.scope;",
			"if (block === null) return read;\n\tconst { start, end } = read.scope;",
			COMMAS,
			[],
		],
		[
			"the form's reading binds it too",
			"if (read === null || read.scope === null) return read;",
			"if (read === null || read.scope === null) return { scope: ownBlock(tokens, at) };",
			FIELDS,
			[],
		],
		[
			"no function or class stands after a loop head's ;",
			'const head = isPunct(tokens[openerBefore(tokens, first)], "(");',
			"const head = false;",
			LOOP_HEADS,
			[],
		],
		[
			"nor does a block",
			'const starts = startsStatement(tokens, open) && !isPunct(tokens[openerBefore(tokens, open)], "(");',
			"const starts = startsStatement(tokens, open);",
			LOOP_OBJECTS,
			[],
		],
		[
			"a comma in type arguments ends no conditional",
			'if (token.value === ">" && !arrowAt(tokens, k - 1)) {',
			"if (k < 0) {",
			BRANCHES,
			[],
		],
		["an element's object is no block", " || jsxBraces(tokens, open - 1)", "", ELEMENTS, []],
		[
			"a block's } ends no value",
			'if (isPunct(tokens[at], "}")) return objectAt(tokens, matchingOpener(tokens, at));\n\treturn endsValue(tokens, at) && (!declares',
			'if (isPunct(tokens[at], "}")) return !blockAt(tokens, matchingOpener(tokens, at));\n\treturn endsValue(tokens, at) && (!declares',
			BRACES,
			[],
		],
		[
			"nor does a word that declares",
			"return endsValue(tokens, at) && (!declares || memberDot(tokens, at - 1));",
			"return endsValue(tokens, at);",
			DECLARED,
			[],
		],
		[
			"a * before an as stands in a clause",
			'return isPunct(lead, ",") || [IMPORT, "export", "type"].some((word) => isName(lead, word));',
			"return lead !== undefined;",
			STARS,
			[],
		],
		[
			"a pattern may follow a declarator with a type",
			"if (written || later || declaringWord(tokens, open) >= 0) return open;",
			"if (written || declaringWord(tokens, open) >= 0) return open;",
			TYPED_LATER,
			[],
		],
		[
			"a void drops its operand",
			'if (operandOf(tokens, first, ["void"]) && !goesOn && next?.type !== "string") return true;',
			"",
			[],
			DROPPED,
		],
		[
			"but not what a member or a template reads",
			'if (operandOf(tokens, first, ["void"]) && !goesOn && next?.type !== "string") return true;',
			'if (operandOf(tokens, first, ["void"])) return true;',
			VOIDS,
			[],
		],
		[
			"a loop's statement goes on past an =",
			"return arrowEnd(tokens, at, true);",
			"return arrowEnd(tokens, at);",
			[],
			LOOPS,
		],
		[
			"a function's body may start on the next line",
			"if (!body || !(typed || functionLed(tokens, open) || headed(tokens, open))) return null;",
			"if (!body || !(typed || headed(tokens, open))) return null;",
			[],
			BELOW,
		],
		[
			"a function's body stands past its return type",
			"const after = typed ? bodyAfter(tokens, close) : close + 1;",
			"const after = close + 1;",
			[],
			RETURNS,
		],
	];

describe("a name two readings take for the file's own", () => {
	it.each(REFUSED)("is the real one %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual(texts);
	});

	it.each(PASSED)("passes for %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual([]);
	});
});

describe("mutations: each rule taken out lets the uses it refuses through", () => {
	it.each(RULES)("%s", (_label, from, to, missed, over) => {
		const copy = scannerCopy(copies, from, to);
		expect(refusedOf(missed, copy)).toEqual([]);
		expect(refusedOf(over, copy)).toEqual(over);
	});
});
