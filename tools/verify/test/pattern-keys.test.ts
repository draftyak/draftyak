import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// The members that reach the Function constructor or a prototype, taken where no dot reads them: by
// the key of any pattern, a parameter's, a catch's or a nested one as much as a declared one; by the
// brackets after a function, a class or an object written in place; and by a class that extends a
// member the reader can't name. And the older setters of a prototype's accessors.

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Each pattern takes KEY as v, and USE runs or writes v: the Function constructor, and a prototype by
// two names.
const taken = (...forms: readonly string[]): string[] =>
	forms.flatMap((form) =>
		[
			["constructor", 'v("return 1")'],
			["__proto__", "v.x = 1"],
			["prototype", "v.x = 1"],
		].map(([key = "", use = ""]) => form.replaceAll("USE", use).replaceAll("KEY", key)),
	);

const FUNCTIONS = taken(
	"export function f({ KEY: v }: any) { USE; }",
	"export class K { m({ KEY: v }: any) { USE; } }",
	"export class K { set x({ KEY: v }: any) { USE; } }",
	"export const o = { async *m(a: any, { KEY: v }: any) { USE; } };",
	"try { void 0; } catch ({ KEY: v }: any) { USE; }",
);
const ARROWS = taken(
	"export const f = ({ KEY: v }: any) => { USE; };",
	"export const f = async (a = 1, { b, KEY: v = 2 }: any = {}) => { USE; };",
	'export const f = ({ "KEY": v }: any) => { USE; };',
	'export const f = ({ ["KEY"]: v }: any) => { USE; };',
	"export const f = (...[{ KEY: v }]: any[]) => { USE; };",
);
const RETURNING = taken(
	"export const f = ({ KEY: v }: any): void => { USE; };",
	"export function f({ KEY: v }: any): { a: 1 } | void { USE; }",
);
const SPLIT = taken('export const f = ({ ["KEY" + ""]: v }: any) => { USE; };');
const LATER = taken("const a: any = {}, { KEY: v }: any = a;\nUSE;");
const LISTED = taken(
	"const [, { KEY: v }]: any = [];\nUSE;",
	"let v: any;\n[{ KEY: v }] = [{}] as any;\nUSE;",
);
const NESTED = taken(
	"const { a: { KEY: v } }: any = {};\nUSE;",
	"for (const { a: [{ KEY: v }] } of [] as any[]) { USE; }",
	"export const f = ({ a: { b: [{ KEY: v }] } }: any) => { USE; };",
);
const ONE_LINE = taken("let v: any;\nif (Date.now() < 0) {} [{ KEY: v }] = [{}] as any; USE;");
const SHORTHAND = [
	'export const f = ({ constructor }: any) => constructor("return 1");',
	"export const f = ({ __proto__ }: any) => { __proto__.x = 1; };",
	'export const f = ({ runInThisContext: run }: any) => run("1");',
];

// Accessors set on a prototype.
const ACCESSORS = [
	'(Object.prototype as any).__defineGetter__("execArgv", () => []);',
	'(Object.prototype as any)["__defineSetter__"]("execArgv", () => {});',
	'const p: any = Array.prototype;\np.__defineGetter__("x", () => 1);',
	'(o as any).__proto__.__defineGetter__("x", () => 1);',
	'const set: any = (Object.prototype as any).__defineGetter__;\nset("x", () => 1);',
];
const SPELLED_ACCESSORS = [
	'(Object.prototype as any)["__define" + "Getter__"]("x", () => 1);',
	'const k = "__defineSetter__";\n(Object.prototype as any)[k]("x", () => 1);',
];

// A class made from a member by a key the reader can't tell, which runs it.
const EXTENDS = [
	"export const g = (o: any, k: string) => { class A extends o[k] {} return A; };",
	"export const g = (o: any, k: string) => class extends o[k] {};",
	"export const g = (o: any, k: string) => class A extends (o[k] as any) {};",
];
const GENERIC = ["export const g = (o: any, k: string) => class A<T> extends o[k] {};"];

// The brackets after a function, a class or an object written in place.
const BRACKETS = [
	'const F: any = function () {}["constructor"];\nF("return 1")();',
	'const F: any = async function* named(a = {}) {}["constructor"];\nF("return 1")();',
	'const F: any = function () {}\n["constructor"];\nF("return 1")();',
	'const F: any = class A<T> {}["constructor"];\nF("return 1")();',
	'const F: any = {}["constructor"];\nF("return 1");',
	'void {}["__proto__"].x;\nvoid ({}["__proto__"].x = 1);',
	'export const g = (k: string) => class {}[k]("return 1");',
	"export const g = (k: string) => { void ({}[k].x = 1); };",
];
const BODIES = ['export const g = (k: string) => function () {}[k]("return 1");'];
const WRAPPED = [
	'export const g = (k: string) => (function () {}[k] as any)("return 1");',
	"export const g = (k: string) => { ({}[k] ?? 1).x = 1; };",
];
const BESIDE = ['export const g = (y: any, k: string) => (y || { a: run })[k]("return 1");'];

const LITERALS = [
	"export const r = { a: run, b: stop }[key as string]();",
	"export const r = {\n\ta: run,\n\tb: stop,\n}[key as string]();",
];
const METHODS = [
	"export class A {\n\tm() {}\n\t[key]() {}\n}",
	"export class A {\n\tstatic {}\n\t[key](a: any): void {}\n}",
];
const CONDITIONS = ["export type A<T, K extends keyof B> = T extends B[K] ? 1 : 2;"];
const CONSTRAINTS = ["export class A<T extends B[K]> {}"];
const PLAIN = [
	"run({ constructor: F, __proto__: null, prototype: 1 });",
	"export const o = { constructor: 1, a: { prototype: 1 } };",
	"export const f = (o: { constructor: any }) => o;",
	"export const f = ({ a }: { constructor: any }) => a;",
	"export const f = ({ a = { constructor: F }, b }: any) => [a, b];",
	"export const r = x ? run({ constructor: F }) : { a: 1 };",
	"switch (a) { case 1: { constructor: F } }",
	"export class K { constructor(private readonly a: any) {} }",
	"const { a: { b: F } }: any = {};\nF();",
	"export const f = ({ __proto__: p }: any) => p.x;",
	"class A {}\nexport const f = (v = A) => v;\nconst { prototype: p }: any = A;\np.x = 1;",
	'class A {}\n(A.prototype as any).__defineGetter__("x", () => 1);',
	'o.__defineGetter__("x", () => 1);',
	'Object.prototype["hasOwnProperty"].call(o, "x");',
	'export class A extends o["Base"] {}',
	"export class A extends o.Base {}",
	'export type A = { a: 1; b: 2 }["a"];',
	"export type V<T> = { [K in keyof T]: 1 }[keyof T];",
	"export const r = { a: 1, b: 2 }[key as string];",
	"if (x) {\n}\n[a, b] = [b, a];",
	"if (x) {\n}\n[key].forEach((n) => run(n));",
];

const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, "a.mts", scanner).length > 0);

const REFUSED: readonly (readonly [string, readonly string[]])[] = [
	["a key of a parameter's or a catch's pattern", [...FUNCTIONS, ...ARROWS, ...RETURNING]],
	["a key by its shorthand or spelled in parts", [...SHORTHAND, ...SPLIT]],
	["a key of a later declarator's or a nested pattern", [...LATER, ...LISTED, ...NESTED]],
	["a key of a pattern after a block on its line", ONE_LINE],
	["an accessor set on a prototype", [...ACCESSORS, ...SPELLED_ACCESSORS]],
	["a class that extends a member it can't name", [...EXTENDS, ...GENERIC]],
	["a member of a function, a class or an object in place", [...BRACKETS, ...BODIES]],
	["such a member in parentheses", [...WRAPPED, ...BESIDE]],
];
const PASSED: readonly (readonly [string, readonly string[]])[] = [
	["a call of an object's own member in place", LITERALS],
	["a method's computed name after another method", METHODS],
	["a type's condition or constraint", [...CONDITIONS, ...CONSTRAINTS]],
	["objects, types, reads and a class of the file's own", PLAIN],
];

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, and the texts passed that the copy refuses.
const RULES: readonly (readonly [string, string, string, readonly string[], readonly string[]])[] =
	[
		[
			"a function's, a method's and a catch's parameters may be patterns",
			'const led = isPunct(tokens[close + 1], "{") || arrowAt(tokens, close + 1);',
			"const led = arrowAt(tokens, close + 1);",
			FUNCTIONS,
			[],
		],
		[
			"an arrow's parameters may be patterns",
			'const led = isPunct(tokens[close + 1], "{") || arrowAt(tokens, close + 1);',
			'const led = isPunct(tokens[close + 1], "{");',
			[...ARROWS, ...SPLIT, ...SHORTHAND],
			[],
		],
		[
			"a return type may stand after the parameters",
			"return led || bodyAfter(tokens, close) >= 0 ? open : -1;",
			"return led ? open : -1;",
			RETURNING,
			[],
		],
		[
			"a parameter list ends in a body",
			"return led || bodyAfter(tokens, close) >= 0 ? open : -1;",
			"return open;",
			[],
			PLAIN.slice(0, 1),
		],
		[
			"a declared pattern may have a type",
			"if (written || later || declaringWord(tokens, open) >= 0) return open;",
			"if (written) return open;",
			LATER,
			[],
		],
		[
			"a pattern may stand in another",
			"const whole = placed && !listed ? patternStart(tokens, outer) : -1;",
			"const whole = -1;",
			[...LISTED, ...NESTED],
			[],
		],
		[
			"a default's object is no pattern",
			"const placed = outer >= 0 && placedIn(tokens, outer, open);",
			"const placed = outer >= 0;",
			[],
			PLAIN.slice(4, 5),
		],
		[
			"a name holds in the block around its whole pattern",
			"if (whole >= 0) return whole;",
			"if (whole >= 0) return open;",
			NESTED.filter((text) => text.includes("v.x")),
			[],
		],
		[
			"a pattern may start after a block on its line",
			'const ends = (wide && isPunct(before, "}")) || endsValue(tokens, at - 1);',
			'const ends = isPunct(before, "}") || endsValue(tokens, at - 1);',
			ONE_LINE,
			[],
		],
		[
			"a value may end in a }",
			'const ends = (wide && isPunct(before, "}")) || endsValue(tokens, at - 1);',
			"const ends = endsValue(tokens, at - 1);",
			[...BRACKETS, ...BODIES],
			[],
		],
		[
			"a chain may start with a value that ends in a }",
			'else if (isPunct(tokens[k], "}")) return { start: matchingOpener(tokens, k), called };',
			"",
			WRAPPED,
			[],
		],
		[
			"a method's name may follow another method",
			'["async", "get", "set", "}"].includes(lead)',
			'["async", "get", "set"].includes(lead)',
			[],
			METHODS,
		],
		[
			"an object in place holds what a call of its member runs",
			"const value = written ?? (lone(owner) ? constant(owner) : null);",
			"const value = lone(owner) ? constant(owner) : null;",
			[],
			LITERALS,
		],
		[
			"such an object stands right before the bracket",
			'const braced = isPunct(tokens[owner], "}") && isPunct(tokens[owner + 1], "[");',
			'const braced = isPunct(tokens[owner], "}");',
			BESIDE,
			[],
		],
		[
			"a function's body is no such object",
			"const written = objectAt(tokens, open) ? ([open, owner] as const) : null;",
			"const written = open >= 0 ? ([open, owner] as const) : null;",
			BODIES,
			[],
		],
		[
			"an accessor set on a prototype is a write",
			"const defines = words.some((word) => ACCESSOR_SETTERS.has(word));",
			"const defines = false;",
			[...ACCESSORS, ...SPELLED_ACCESSORS],
			[],
		],
		[
			"an accessor's setter may be spelled in parts",
			'const words = spelled ?? [read.name ?? ""];',
			'const words = [read.name ?? ""];',
			SPELLED_ACCESSORS,
			[],
		],
		[
			"a class runs what it extends",
			'if (isName(tokens[start - 1], "extends") && classHead(tokens, start - 1)) return "called";',
			"",
			[...EXTENDS, ...GENERIC],
			[],
		],
		[
			"a type's extends runs nothing",
			'if (isName(tokens[start - 1], "extends") && classHead(tokens, start - 1)) return "called";',
			'if (isName(tokens[start - 1], "extends")) return "called";',
			[],
			CONDITIONS,
		],
		[
			"a class may have type parameters",
			'const name = isPunct(tokens[at - 1], ">") ? typeArgumentsStart(tokens, at - 1) - 1 : at - 1;',
			"const name = at - 1;",
			GENERIC,
			[],
		],
	];

describe("constructor, prototype and __proto__ taken without a dot", () => {
	it.each(REFUSED)("refuses %s", (_label, texts) => {
		expect(texts.filter((text) => refusals(text).length === 0)).toEqual([]);
	});

	it.each(PASSED)("passes %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual([]);
	});

	describe("mutations: each rule taken out lets the forms it refuses through", () => {
		it.each(RULES)("%s", (_label, from, to, missed, over) => {
			const copy = scannerCopy(copies, from, to);
			expect(refusedOf(missed, copy)).toEqual([]);
			expect(refusedOf(over, copy)).toEqual(over);
		});
	});
});
