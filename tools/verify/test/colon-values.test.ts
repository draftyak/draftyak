// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a sample is module text with a template.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals } from "./scan-check.ts";

// A : after a ) starts a return type only where the ) ends a parameter list. After a conditional's first
// branch or a case's value, what follows the : is code.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

const EVIL = '"--import=./gen/x.mjs"';
// Code after the :, with what the scanner refuses of it.
const VALUES: readonly (readonly [string, readonly string[]])[] = [
	['eval("1")', ["eval:unread"]],
	['Function("return 1")()', ["Function:unread"]],
	[`process.env.NODE_OPTIONS = ${EVIL}`, ["NODE_OPTIONS:unread"]],
	[`process.argv.splice(1, 1, ${EVIL})`, ["argv:unread"]],
	['process.binding("spawn_sync")', ["binding:unread"]],
];

// Each a whole module, its file's name where that isn't .mts, and what the scanner refuses.
type Row = readonly [label: string, text: string, refused: readonly string[], file?: string];

const CODE: readonly Row[] = [
	...VALUES.flatMap(([code, refused]): Row[] => [
		[`a conditional's second branch: ${code}`, `void (c ? String(1) : ${code});\n`, refused],
		[`a case: ${code}`, `switch (c) {\n\tcase Number(1): ${code};\n}\n`, refused],
	]),
	["a const the conditional gives eval", 'const f = c ? (1) : eval;\nf("1");\n', ["eval:unread"]],
	[
		"a const a case holds",
		'let f;\nswitch (c) {\n\tcase (1): f = eval;\n}\nf("1");\n',
		["eval:unread"],
	],
	["an argument", "run(c ? (1) : eval);\n", ["eval:unread"]],
	["a statement in a block", '{\n\tc ? (1) : eval("1");\n}\n', ["eval:unread"]],
	[
		"type arguments with a comma before",
		'void (c ? new Map<string, number>() : eval("1"));\n',
		["eval:unread"],
	],
	[
		"an arrow with a return type in the first branch",
		'void (c ? (a) => (b: any): any => f(b) : eval("1"));\n',
		["eval:unread"],
	],
	["one with no parameter's type", 'void (c ? (a): any => f(a) : eval("1"));\n', ["eval:unread"]],
	["a conditional in the first branch", 'void (c ? d ? (1) : (2) : eval("1"));\n', ["eval:unread"]],
	[
		"a conditional in the second branch",
		'void (c ? (1) : d ? (2) : eval("1"));\n',
		["eval:unread"],
	],
	[
		"a conditional before a case's :",
		'switch (c) {\n\tcase d ? 1 : f(2): eval("1");\n}\n',
		["eval:unread"],
	],
	["a class before the ?", 'void (class extends Object {} ? (1) : eval("1"));\n', ["eval:unread"]],
	["a type alias on the line before", 'type A = string\nc ? (1) : eval("1");\n', ["eval:unread"]],
	[
		"one before a ( at a line's start",
		'type A = string\n(c) ? (1) : eval("1");\n',
		["eval:unread"],
	],
	["a template's ) before", 'void (c ? `${f(1)}` : eval("1"));\n', ["eval:unread"]],
	["a JSX element before", 'void (c ? <a /> : eval("1"));\n', ["eval:unread"], "a.tsx"],
	["JavaScript", 'void (c ? f(1) : eval("1"));\n', ["eval:unread"], "a.mjs"],
	[
		"require",
		'const load = c ? (1) : require;\nload("./gen/x.cjs");\n',
		["require:unread"],
		"a.cts",
	],
	[
		"an arrow after a name in parentheses, no parameter of it",
		'const y = c ? (eval) : (b) => eval("1");\n',
		["eval:unread", "eval:unread"],
	],
	[
		"the same with an arrow after that",
		'const y = c ? (eval) : b => (d: any): any => eval("1");\n',
		["eval:unread", "eval:unread"],
	],
];

const TYPES: readonly (readonly [string, string])[] = [
	["a function's", "function f(a): Function {\n\treturn g;\n}\n"],
	[
		"an overload's",
		"function f(a: number): Function;\nfunction f(a: any): Function {\n\treturn g;\n}\n",
	],
	["an arrow's", "const f = (a): Function => g;\n"],
	["a method's", "class K {\n\ta = c ? 1 : 2\n\tm(a): Function {\n\t\treturn g;\n\t}\n}\n"],
	["an object's method's", "const o = { a: c ? 1 : 2, m(a): Function { return g; } };\n"],
	["an interface's method's", "interface I {\n\ta?: string\n\tm(a: number): Function;\n}\n"],
	["an optional method's", "interface I {\n\tm?(a: number): Function;\n\tn?(): Function;\n}\n"],
	["a call signature's", "type F = { (a: number): Function; new (a: number): Function };\n"],
	[
		"an arrow's in a conditional's first branch",
		"const f = c ? (a: number): Function => g : null;\n",
	],
	["one's with no parameter's type", "const f = c ? (a): Function => g : null;\n"],
	["an arrow's in the second branch", "const f = c ? null : (a): Function => g;\n"],
	["a function's in a conditional", "const f = c ? function (): Function { return g; } : null;\n"],
	[
		"a function's after a case",
		"switch (c) {\n\tcase 1:\n\t\tfunction f(a): Function { return g; }\n}\n",
	],
	["a conditional type's", "type F<T> = T extends string ? (T) : Function;\n"],
	["one's over lines", "export type F<T> = T extends string\n\t? (T)\n\t: Function;\n"],
	["an optional parameter's", "const f = (b, a?: Function) => a;\n"],
];

describe("a : after a )", () => {
	it("starts code after a conditional's first branch and a case's value", () => {
		for (const [label, text, refused, file] of CODE) {
			expect([label, refusals(text, file)]).toEqual([label, refused]);
		}
	});

	it("starts a type after a parameter list and in a conditional type, and one after a name does", () => {
		for (const [label, text] of TYPES) expect([label, refusals(text)]).toEqual([label, []]);
	});

	it("leaves a parameter named __filename the arrow's own in a conditional's first branch", () => {
		const text =
			'const { createRequire } = require("node:module");\nconst load = c ? (__filename): any => createRequire(__filename)("./x.cjs") : null;\n';
		expect(refusals(text, "a.cts")).toEqual(["create-require:other-base"]);
	});

	it("is told by the ? or the case that waits for it", () => {
		const every = scannerCopy(copies, "list = owed === 0 || empty", "list = true || empty");
		for (const [code, refused] of VALUES) {
			for (const text of [
				`void (c ? String(1) : ${code});\n`,
				`switch (c) { case (1): ${code}; }\n`,
			]) {
				expect([text, refusals(text), refusals(text, "a.mts", every)]).toEqual([text, refused, []]);
			}
		}
	});
});
