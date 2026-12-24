import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A name bound again by a later declarator with a type and a value (const a = 1, K: string = "x"), by
// a using declaration, or as a parameter of a method named if, for, while, with or switch, used where
// the check could take what a const of the same name holds; and a declare const, which binds nothing.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

type Rows = Readonly<Record<string, string>>;
const KEY = 'const K = "SAFE_NAME";\n';
const SET = 'process.env[K] = "--require ./gen/x.cjs";';
const CHILD =
	'import { execFileSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\n';
const PLACED = `${CHILD}const script = fileURLToPath(new URL("./x.mjs", import.meta.url));\n`;
const START = "execFileSync(process.execPath, [script]);";
const within = (lines: string, before = KEY, use = SET): string =>
	`${before}export function f() {\n\t${lines}\n\t${use}\n}\nf();\n`;
const ofObject = (lines: string): string =>
	`const k = "safe";\nexport function f(o: any) {\n\t${lines}\n\treturn o[k];\n}\n`;

// A later declarator's name, each file refused.
const LATER: Rows = {
	"const.test.ts": within('const a = 1, K: string = "NODE_OPTIONS";'),
	"const.mts": within('const a = 1, K: string = "NODE_OPTIONS";'),
	"const.cts": `${KEY}function f() {\n\tconst a = 1, K: string = "NODE_OPTIONS";\n\t${SET}\n}\nf();\n`,
	"let.mts": within('let a: number = 1, K: any = "NODE_OPTIONS";'),
	"var.mts": within('{\n\t\tvar a = 1, K: string = "NODE_OPTIONS";\n\t}'),
	"loop.test.ts": `${KEY}for (let i = 0, K: string = "NODE_OPTIONS"; i < 1; i++) ${SET}\n`,
	"function-type.mts": within('const a = 1, K: () => string = () => "NODE_OPTIONS";'),
	"exec-argv.mts": within(
		'const a = 1, K: any = "push";',
		'const K = "at";\n',
		'process.execArgv[K]("--require=./gen/x.cjs");',
	),
	"argv.mts": within(
		'const a = 1, K: any = "push";',
		'const K = "at";\n',
		'process.argv[K]("--require=./gen/x.cjs");',
	),
	"delete.mts": within('const a = 1, K: string = "NODE_OPTIONS";', KEY, "delete process.env[K];"),
	"options.mts": within(
		'const a = 1, E: any = { NODE_OPTIONS: "--require=./gen/x.cjs" };',
		`${CHILD}const E = { SAFE_NAME: "1" };\n`,
		'execFileSync("git", ["--version"], { env: E });',
	),
	"script.mts": within('const a = 1, script: string = "./gen/x.mjs";', PLACED, START),
	"program.mts": within(
		"const a = 1, P: string = process.execPath;",
		`${CHILD}const P = "git";\n`,
		'execFileSync(P, ["./gen/x.cjs"]);',
	),
	"conditional.mts": within(
		"const a = 1, P: A extends B ? string : string = held();",
		`${CHILD}const P = "git";\n`,
		'execFileSync(P, ["status"]);',
	),
	"hoisted.mts": within(
		'{\n\t\tvar a = 1, P: string = "sh";\n\t}',
		`${CHILD}const P = "git";\n`,
		'execFileSync(P, ["status"]);',
	),
	"member.mts": ofObject('{\n\t\tvar a = 1, k: string = "constructor";\n\t}'),
};
const BASE = "class Base {}\n";
const WRITE = 'Base.prototype.cwd = "x";';
const PATTERNS: Rows = {
	"object.mts": within('let a = 1, { K }: any = { K: "NODE_OPTIONS" };'),
	"array.mts": within('let a = 1, [K]: any = ["NODE_OPTIONS"];'),
	"class.mts": within("const a = 1, { Base }: any = { Base: Object };", BASE, WRITE),
};
const USING: Rows = {
	"first.mts": `${KEY}{\n\tusing K: any = { toString: () => "NODE_OPTIONS", [Symbol.dispose]() {} };\n\t${SET}\n}\n`,
	"later.mts": within("using a = held(), K: any = held();"),
	"class.mts": within("using Base: any = held();", BASE, WRITE),
	"awaited.mts": `${KEY}export async function f() {\n\tawait using K: any = held();\n\t${SET}\n}\n`,
};
// The same after a value whose type arguments hold a comma.
const ARGUED: Rows = {
	"call.mts": within('const a = new Map<string, any>(), K: string = "NODE_OPTIONS";'),
	"cast.test.ts": within('const a = {} as Map<string, any>, K: string = "NODE_OPTIONS";'),
	"names.mts": within('const a = new Held<string, T, U>(), K: string = "NODE_OPTIONS";'),
	"lines.mts": within(
		'const a = new Held<\n\t\tstring,\n\t\tany\n\t>(),\n\t\tK: string = "NODE_OPTIONS";',
	),
	"program.mts": within(
		"const a = new Map<string, any>(), P: string = process.execPath;",
		`${CHILD}const P = "git";\n`,
		'execFileSync(P, ["./gen/x.cjs"]);',
	),
};
const LITERAL_TYPES: Rows = {
	"literals.mts": within(
		'const a = new Held<1, (x: T) => U, "a" | "b", [1, 2]>(), K: string = "NODE_OPTIONS";',
	),
};
const ARGUED_MEMBERS: Rows = {
	"name.mts": ofObject('const a = new Map<string, any>(), k: string = "constructor";'),
	"literal.mts": ofObject('const a = new Held<string, "b">(), k: string = "constructor";'),
};

// The parameters of a method named by a statement's word, each file refused.
const OBJECTS: Rows = {
	...Object.fromEntries(
		["if", "for", "while", "with", "switch"].map((word) => [
			`${word}.mjs`,
			`${KEY}const o = { ${word}(K) { ${SET} } };\no.${word}("NODE_OPTIONS");\n`,
		]),
	),
	"if.cjs": `${KEY}const o = { if(K) { ${SET} } };\no.if("NODE_OPTIONS");\n`,
	"if.test.ts": `${KEY}const o = { if(K: any) { ${SET} } };\no.if("NODE_OPTIONS");\n`,
	"quoted.mjs": `${KEY}const o = { "if"(K) { ${SET} } };\no.if("NODE_OPTIONS");\n`,
	"rest.mjs": `${KEY}const o = { if(...K) { ${SET} } };\no.if("NODE_OPTIONS");\n`,
	"nested.mjs": `${KEY}export const o = { a: { if(K) { ${SET} } } };\n`,
	"default.mjs": `${KEY}export default { if(K) { ${SET} } };\n`,
	"branch.mjs": `${KEY}export const o = x ? 1 : { if(K) { ${SET} } };\n`,
	"class.mjs": `${BASE}const o = { if(Base) { ${WRITE} } };\no.if(Object);\n`,
	"exec-argv.mjs":
		'const K = "at";\nconst o = { if(K) { process.execArgv[K]("--require=./gen/x.cjs"); } };\no.if("push");\n',
	"script.mjs": `${PLACED}export const o = { if(script) { ${START} } };\no.if("./gen/x.mjs");\n`,
	"program.mjs": `${CHILD}const P = "git";\nconst o = { if(P) { execFileSync(P, ["./gen/x.cjs"]); } };\no.if(process.execPath);\n`,
};
const CLASSES: Rows = {
	"static.mjs": `${KEY}class A { static if(K) { ${SET} } }\nA.if("NODE_OPTIONS");\n`,
	"private.mjs": `${KEY}class A { static #if(K) { ${SET} } static { A.#if("NODE_OPTIONS"); } }\n`,
	"setter.mjs": `${KEY}class A { set if(K) { ${SET} } }\nnew A().if = "NODE_OPTIONS";\n`,
};

const DECLARED: Rows = {
	"declared.mts": `declare const K = "SAFE_NAME";\n(globalThis as any).K = "NODE_OPTIONS";\n${SET}\n`,
	"declared.cts": `declare const K = "SAFE_NAME";\n(globalThis as any).K = "NODE_OPTIONS";\n${SET}\n`,
	"declared.test.ts": `declare const K = "SAFE_NAME";\n(globalThis as any).K = "NODE_OPTIONS";\n${SET}\n`,
	"exec-argv.mts":
		'declare const K = "at";\n(globalThis as any).K = "push";\nprocess.execArgv[K]("--require=./gen/x.cjs");\n',
};

const PLAIN = 'process.env[K] = "1";';
// Files that bind nothing again where the constant is used, each passed.
const ALLOWED: Rows = {
	"read.mts": within("const a = 1, b: string = K;", KEY, "process.env[K] = b;"),
	"key.mts": `${KEY}const o: any = { a: 1, K: 2 };\nprocess.env[K] = String(o.a);\n`,
	"type-member.mts": `${KEY}type T = { a: 1, K: string };\n${PLAIN}\n`,
	"compared.mts": within("const a = 1 < 2, b: boolean = 3 > (2);", KEY, PLAIN),
	"elsewhere.mts": `${CHILD}const P = "git";\nexport function g() {\n\tconst a = 1, P: string = "x";\n\treturn [a, P];\n}\nexecFileSync(P, ["--version"]);\n`,
	"pattern-elsewhere.mts": `${CHILD}const P = "git";\nexport function g() {\n\tconst a = 1, { P }: any = { P: "x" };\n\treturn [a, P];\n}\nexecFileSync(P, ["--version"]);\n`,
	"method-elsewhere.mjs": `${CHILD}const P = "git";\nexport const o = { if(P) { return P; } };\nexecFileSync(P, ["--version"]);\n`,
	"other-name.mts": `${CHILD}const P = "git";\nexport function g() {\n\tconst a = 1, Q: string = "x";\n\treturn [a, Q];\n}\nexecFileSync(P, ["--version"]);\n`,
	"another-key.mts": ofObject('const a = new Map<string, any>(), b: string = "constructor";'),
	"declared-other.mts": `declare const L: string;\n${KEY}${PLAIN}\n`,
};
// Statement heads, which bind nothing, wherever a statement may stand.
const HEADS: Rows = {
	"if.mjs": `${KEY}if (K) { ${PLAIN} }\n`,
	"while.mjs": `${KEY}while (K) { ${PLAIN} break; }\n`,
	"switch.mjs": `${KEY}switch (K) { default: ${PLAIN} }\n`,
	"for.mjs": `${KEY}for (const x of [K]) { ${PLAIN} }\n`,
	"method.mts": `${KEY}class A { m(x: string): void { if (K) { ${PLAIN} } } }\n`,
	"arrow.mjs": `${KEY}const f = () => { if (K) { ${PLAIN} } };\n`,
};
const LABELLED: Rows = {
	"label.mjs": `${KEY}x: { if (K) { ${PLAIN} } }\n`,
	"case.mjs": `${KEY}switch (1) { case 1: { if (K) { ${PLAIN} } } default: { if (K) { ${PLAIN} } } }\n`,
};
const STATIC: Rows = { "static.mjs": `${KEY}class A { static { if (K) { ${PLAIN} } } }\n` };

// The files of `rows` the scanner, or a copy of it, refuses.
const refusedOf = (rows: Rows, scanner?: Scanner): string[] =>
	Object.keys(rows).filter((file) => refusals(rows[file] ?? "", file, scanner).length > 0);

const REFUSED: readonly (readonly [string, Rows])[] = [
	["a later declarator with a type and a value binds", LATER],
	["a later pattern with a type binds", PATTERNS],
	["a using declaration binds", USING],
	["a declarator after a value with type arguments binds", { ...ARGUED, ...LITERAL_TYPES }],
	["such a declarator binds as a member's key", ARGUED_MEMBERS],
	["a parameter of an object's method named by a statement's word binds", OBJECTS],
	["a parameter of a class's method named by a statement's word binds", CLASSES],
	["a declare const names and nothing binds", DECLARED],
];
const PASSED: readonly (readonly [string, Rows])[] = [
	["a value, a key, a type's member or another scope names again", ALLOWED],
	["a statement's head reads", { ...HEADS, ...LABELLED, ...STATIC }],
];

const only = (rows: Rows, ...files: readonly string[]): Rows =>
	Object.fromEntries(files.map((file) => [file, rows[file] ?? ""]));
// The rows an earlier rule refuses too are left out of a copy's: a program the reader can't place.
const but = (rows: Rows, file: string): Rows =>
	Object.fromEntries(Object.entries(rows).filter(([name]) => name !== file));

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the files refused that the
// copy passes, and the files passed that the copy refuses.
const RULES: readonly (readonly [string, string, string, readonly Rows[], Rows])[] = [
	[
		"a later declarator with a type and a value is read",
		"if (annotated && (!first || using)) typed.set(at, token.value);",
		"",
		[but(LATER, "program.mts"), PATTERNS, USING, but(ARGUED, "program.mts"), LITERAL_TYPES],
		{},
	],
	[
		"a pattern may be such a declarator's",
		"isName(lead, word)) || typedLater(tokens, open);",
		"isName(lead, word));",
		[PATTERNS],
		{},
	],
	[
		"a using's first declarator is one",
		"if (annotated && (!first || using))",
		"if (annotated && !first)",
		[but(USING, "later.mts")],
		{},
	],
	[
		"a comma in type arguments ends no value",
		"if (!first) end = valueEnd(tokens, end);",
		"",
		[but(ARGUED, "program.mts"), LITERAL_TYPES],
		{},
	],
	[
		"a declarator's target is found past such a comma",
		"if (!valued && at === keyword + 1) return null;",
		"if (!valued) return null;",
		[ARGUED_MEMBERS],
		{},
	],
	[
		"a type argument may be no name",
		"if (!named && at === keyword + 1) return null;",
		"if (!named) return null;",
		[only(ARGUED_MEMBERS, "literal.mts")],
		{},
	],
	[
		"a conditional type is read to its end",
		'if (isName(token, "extends")) conditional = true;',
		"",
		[only(LATER, "conditional.mts")],
		{},
	],
	[
		"a later var is hoisted where a program is named",
		'return holdsIn(site, typedLater(tokens, site) ?? "");',
		"return blockOf(tokens, site);",
		[only(LATER, "hoisted.mts")],
		{},
	],
	[
		"a later var is hoisted where a member is keyed",
		'if (typedLater(tokens, at) === "var") return whole;',
		"",
		[only(LATER, "member.mts")],
		{},
	],
	[
		"a later declarator holds in its own block",
		'if (typedLater(tokens, site)) return holdsIn(site, typedLater(tokens, site) ?? "");',
		"",
		[],
		only(ALLOWED, "elsewhere.mts"),
	],
	[
		"a later pattern holds in its own block",
		'} else if (typedLater(tokens, open)) return holdsIn(open, typedLater(tokens, open) ?? "");',
		"}",
		[],
		only(ALLOWED, "pattern-elsewhere.mts"),
	],
	[
		"a class's name may be bound again so",
		"if (writtenAt(tokens, k) || typedLater(tokens, k)) return true;",
		"if (writtenAt(tokens, k)) return true;",
		[only(USING, "class.mts")],
		{},
	],
	[
		"an object literal's method is no statement",
		"return !classBody(tokens, holder) && !objectAt(tokens, holder);",
		"return !classBody(tokens, holder);",
		[but(OBJECTS, "program.mjs")],
		{},
	],
	[
		"a class's method is no statement",
		"return !classBody(tokens, holder) && !objectAt(tokens, holder);",
		"return !objectAt(tokens, holder);",
		[CLASSES],
		{},
	],
	[
		"a key's object is told from a label's block",
		"return branched(tokens, open - 1) || objectAt(tokens, openerBefore(tokens, open - 1));",
		"return branched(tokens, open - 1);",
		[only(OBJECTS, "nested.mjs")],
		{},
	],
	[
		"a conditional's object is told from a label's block",
		"return branched(tokens, open - 1) || objectAt(tokens, openerBefore(tokens, open - 1));",
		"return objectAt(tokens, openerBefore(tokens, open - 1));",
		[only(OBJECTS, "branch.mjs")],
		{},
	],
	[
		"a label's and a case's block holds statements",
		'if (!isPunct(tokens[open - 1], ":")) return true;\n\treturn branched',
		"return true;\n\treturn branched",
		[],
		LABELLED,
	],
	[
		"a static block holds statements",
		'if (endsValue(tokens, open - 1)) return false;\n\tif (!isPunct(tokens[open - 1], ":"))',
		'if (!isPunct(tokens[open - 1], ":"))',
		[],
		STATIC,
	],
	[
		"a method's parameter holds in its body",
		"if (arrow || (body && !statementHead(tokens, open))) return scopeOf(tokens, site);",
		"if (arrow) return scopeOf(tokens, site);",
		[],
		only(ALLOWED, "method-elsewhere.mjs"),
	],
	[
		"a method's parameter may bind a class's name again",
		"if (alone && !statementHead(tokens, open) && (arrow || body)) return true;",
		"if (alone && arrow) return true;",
		[only(OBJECTS, "class.mjs")],
		{},
	],
	[
		"a declare const binds nothing",
		'if (isName(tokens[k - 1], "declare")) continue;',
		"",
		[DECLARED],
		{},
	],
];

describe("a name bound again", () => {
	it.each(REFUSED)("is refused where %s it", (_label, rows) => {
		expect(refusedOf(rows)).toEqual(Object.keys(rows));
	});

	it.each(PASSED)("is the constant's where %s it", (_label, rows) => {
		expect(refusedOf(rows)).toEqual([]);
	});

	it.each(RULES)("holds by the rule that %s", (_label, from, to, missed, over) => {
		const copy = scannerCopy(copies, from, to);
		for (const rows of missed) {
			expect(refusedOf(rows)).toEqual(Object.keys(rows));
			expect(refusedOf(rows, copy)).toEqual([]);
		}
		expect(refusedOf(over)).toEqual([]);
		expect(refusedOf(over, copy)).toEqual(Object.keys(over));
	});
});
