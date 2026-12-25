// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import {
	literals,
	moduleOptions,
	relativeLiterals,
	runnerSettings,
	runtimeSpecifiers,
	type ScannedModule,
	scanModule,
	type Unplaced,
} from "../lib/imports.ts";
import { COMPARISON, comparisonWithout, mutatedLibrary } from "./temp-repo.ts";

const kinds = (text: string): string[][] => literals(text).map(({ kind, value }) => [kind, value]);
// A backslash, so escapes reach the scanner as source text.
const bs = "\\";
// The two line breaks besides LF and CR.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

// The folder that holds this file's mutated copies of the gate's library.
let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// A line that loads ./after.ts, which each division sample must leave readable.
const AFTER = 'export const load = () => import("./after.ts");';

// Each sample divides or starts a regular expression where the token before it says so; the
// dynamic imports it holds besides AFTER's.
const DIVISIONS: readonly (readonly [string, string, (readonly string[])?])[] = [
	[
		"a non-null value divided in a substitution",
		"export const rate = (n: number | undefined, s: number): string => `${n! / s}/s`;",
	],
	[
		"a postfix ++ divided",
		"export function f(i: number, n: number): string { const share = i++ / n; return `${share}/${n}`; }",
	],
	[
		"a postfix -- divided",
		"export function f(i: number, n: number): string { const share = i-- / n; return `${share}/${n}`; }",
	],
	[
		"a regular expression after if's parentheses",
		"export function f(s: string): boolean { if (s) /`/.test(s); return false; }",
	],
	[
		"a property named in, divided",
		"export const g = (o: { in: number }, n: number): string => `${o.in / n}/s`;",
	],
	[
		"a non-null value divided, with another division on the line",
		"export const h = (a: number | null, b: number, c: number): number => a! / b + c / 2;",
	],
	[
		"a non-null value divided before a quoted path and an import on the line",
		'export const k = (a: number | null, b: number) => [a! / b, "x/y", import("./gen/x.js")];',
		["./gen/x.js"],
	],
	[
		"a non-null value divided before a line comment holding a backtick",
		"export const m = (a: number | null, b: number): number => a! / b; // see `ratio",
	],
	[
		"a non-null value divided before templates whose text reads like code",
		[
			"export const rate = (n: number | undefined, s: number): string => `${n! / s}/s`;",
			"export const help = `usage`;",
			'export const sample = "x";',
			'export const doc = `write: import x from "../../../../elsewhere/x.js"`;',
		].join("\n"),
	],
	[
		"a definite assignment, then a division",
		"export class C { x!: number; half(): number { return this.x / 2; } }",
	],
	[
		"a non-null value divided in parentheses in a substitution",
		"export const pct = (done: number | undefined, all: number): string => `${(done! / all) * 100}% of 1/2`;",
	],
	[
		"a property named of, divided",
		"export const half = (o: { of: number }): string => `${o.of / 2}/s`;",
	],
	[
		"a property named return, divided",
		"export const third = (o: { return: number }): string => `${o.return / 3}/s`;",
	],
	["of outside a for head, divided", "export const halve = (of: number): string => `${of / 2}/s`;"],
	[
		"a regular expression after while's parentheses",
		"export function w(s: string): void { while (s) /`/.test(s); }",
	],
	[
		"a regular expression after for's parentheses",
		"export function g(s: string): void { for (;;) /`/.test(s); }",
	],
	[
		"a regular expression after for await's parentheses",
		"export async function h(xs: AsyncIterable<string>): Promise<void> { for await (const x of xs) /`/.test(x); }",
	],
	["a regular expression after with's parentheses", "function w(o, s) { with (o) /`/.test(s); }"],
	[
		"a regular expression as a for head's of value",
		"export function k(s: string): void { for (const m of /`/g.exec(s) ?? []) void m; }",
	],
	["a regular expression after default", "export default /`/.source;"],
	["a regular expression after extends", "export class E extends /`/.constructor {}"],
	["a regular expression after a spread's typeof", "export const kinds = [...typeof /`/];"],
	[
		"a regular expression after debugger and a line break",
		"export function f(s: string): boolean { debugger\n/`/.test(s); return true; }",
	],
	["a regular expression after break and a line break", "for (;;) { break\n/[`]/; }"],
	[
		"a regular expression after continue, a label and a line break",
		"outer: for (;;) { continue outer\n/[`]/; }",
	],
	[
		"an element divided before a quoted slash",
		'export const f = (a: number[]) => { const b = a[0] / 2; const q = "/"; import("./gen/y.ts"); return [b, q]; }; // "',
		["./gen/y.ts"],
	],
];

// A ! after a block comment that holds a line break, which starts an expression.
const COMMENTED_BREAK = "let s = '';\nconst t = s /*\n*/ !/'/.test(s); import('./gen/y.ts'); // '";

// Whether a sample, its lines joined by `lineBreak` and followed by AFTER, reads as the module
// does: every literal of kind other but its dynamic imports and AFTER's.
function readsDivision(
	read: typeof literals,
	sample: string,
	loads: readonly string[] = [],
	lineBreak = "\n",
): boolean {
	const found = read([...sample.split("\n"), AFTER].join(lineBreak));
	const dynamic = found.filter(({ kind }) => kind === "dynamic").map(({ value }) => value);
	return (
		found.every(({ kind }) => kind === "dynamic" || kind === "other") &&
		JSON.stringify(dynamic) === JSON.stringify([...loads, "./after.ts"])
	);
}

describe("division against a regular expression", () => {
	it("settles division against a regular expression from the token before it, and reads the import after each", () => {
		for (const [label, sample, loads] of DIVISIONS) {
			expect([label, readsDivision(literals, sample, loads)]).toEqual([label, true]);
		}
	});

	it("reads a ! after a line break as the start of an expression", () => {
		for (const sample of ["export const a = b\n!/`/.test(s);", "i\n++/`/.lastIndex;"]) {
			expect([sample, readsDivision(literals, sample)]).toEqual([sample, true]);
		}
		// On the value's own line it is a non-null assertion, and the slash divides.
		expect(readsDivision(literals, "export const a = b! / c; // `")).toBe(true);
		// A block comment that holds a line break counts as one.
		expect(readsDivision(literals, COMMENTED_BREAK, ["./gen/y.ts"])).toBe(true);
	});

	it("settles division the same with CRLF and U+2028 line breaks", () => {
		for (const lineBreak of ["\r\n", LS, PS]) {
			for (const [label, sample, loads] of DIVISIONS) {
				expect([label, readsDivision(literals, sample, loads, lineBreak)]).toEqual([label, true]);
			}
			const own = `export const a = b${lineBreak}!/\`/.test(s);`;
			expect(readsDivision(literals, own, [], lineBreak)).toBe(true);
		}
	});
});

// Texts whose unsettled places read two ways give two sets of literals: a slash after an object's
// } or a function's, after yield or await used as names, and an HTML-like comment in a script.
const TWO_WAYS: readonly (readonly [string, string])[] = [
	["a slash after an object's }", 'exports.v = {} / require("./gen/x.cjs") / 1;'],
	["a slash after a function's }", 'export const v = function () {} / import("./gen/x.js") / 1;'],
	[
		"a slash after yield as a name",
		'var yield = 4;\nexports.v = yield / require("./gen/x.cjs") / 1;',
	],
	[
		"a slash after await as a name",
		'var await = 4;\nexports.v = await / require("./gen/x.cjs") / 1;',
	],
	[
		"a slash after of as a name in a for head",
		'var of = 4;\nfor (const x of [of / require("./gen/x.cjs") / 1]) exports.v = x;',
	],
	["an HTML-like comment's opener", '<!-- `\nrequire("./gen/x.cjs");\n// `'],
	["an HTML-like comment's closer", 'x = 1\n--> `\nrequire("./gen/x.cjs");\n// `'],
	["an HTML-like comment's closer at the text's start", '--> `\nrequire("./gen/x.cjs");\n// `'],
	[
		"a slash whose readings differ in an unplaced call alone",
		"exports.v = {} / (0, require)(x) / 1;",
	],
	[
		"a slash after a type argument list's >",
		'function f<T>(): number { return 1; }\nexport const v = f<string> / import("./gen/x.js") / 1;',
	],
	[
		"a slash after a cast's type arguments",
		'export const v = x as Array<Array<string>> / import("./gen/x.js") / 1;',
	],
	["a slash after void as a type", 'export const v = x as void / import("./gen/x.js") / 1;'],
];

// A legacy octal escape in a string, and code point escapes longer than 64 characters in a string
// and in a name.
const LONG_ESCAPES = [
	`require('./gen/${bs}170.cjs');`,
	`require('./gen/x${bs}u{${"0".repeat(70)}2e}cjs');`,
	`${bs}u{${"0".repeat(70)}72}equire('./gen/y.cjs');`,
].join("\n");

// A regular expression right after an arrow, which only starts one: its > closes no type arguments.
const ARROW_PATTERN = "export const f = (s: string) => /'/.test(s);";

describe("places the token before can't settle", () => {
	it("reads a module both ways where a slash follows a } or yield or await, and at an HTML-like comment, and reports one that reads two ways as open", () => {
		for (const [label, text] of TWO_WAYS) {
			expect([label, scanModule(text).open]).toEqual([label, true]);
		}
		// Both ways give the same literals: a block's } before a regular expression, and a slash no
		// regular expression can end on its line.
		for (const text of [
			"if (a) {} /x/.test(s);\nexport {};",
			'exports.v = {} / 2;\nrequire("./a.cjs");',
			"async function f() { await /x/.exec(s); }",
			ARROW_PATTERN,
		]) {
			expect([text, scanModule(text).open]).toEqual([text, false]);
		}
	});

	it("reads a runner config's settings both ways at the same places", () => {
		const text = "const a = {} / { alias } / 1;\nexport default a;";
		expect(runnerSettings(text).open).toBe(true);
		expect(runnerSettings("export default { test: {} };").open).toBe(false);
		// Readings that differ in a module key's values alone, and in an unread key alone.
		expect(runnerSettings(SETTINGS_VALUES).open).toBe(true);
		expect(runnerSettings(SETTINGS_UNPLACED).open).toBe(true);
	});

	it("reads a module past READINGS readings as one it can't read, and a --> inside a line one way", () => {
		expect(scanModule(MANY_READINGS).open).toBe(true);
		expect(scanModule(MID_LINE_CLOSER).open).toBe(false);
	});
});

// A config whose two readings differ in a module key's values alone (S is bound in one), and one
// whose readings differ in an unread key alone.
const SETTINGS_VALUES =
	'const z = {} / 1; const S = "./a.ts"; /2;\nexport default { test: { setupFiles: [S] } };\n';
const SETTINGS_UNPLACED = "const z = {} / 1; export default { [k]: 1 }; /2;\n";
// More unsettled places than the scanner reads, each read the same both ways.
const MANY_READINGS = `${"if (a) {} /x/.test(s);\n".repeat(65)}export {};\n`;
// A --> after a value on its line, which only a line's start makes a comment.
const MID_LINE_CLOSER = 'while (i-->0) require("./a.cjs");\n';

// A runner config whose test.projects a call behind a slash changes, and the call.
const PROJECTS = "const config = { test: { projects: [] } };\n";
const PROJECTS_END = "export default config;\n";
const PUSHED = `config.test.projects.push("..${bs}x2f..${bs}x2fe2e")`;

// Each hides a loading call, or a change to a runner config's test.projects, behind a slash after
// }, ), ], ++ or -- that the scanner reads one way and a module may read the other, and the
// regular expression the slash is refused as: three runner configs, then one module per place.
const MISREAD_SLASHES: readonly (readonly [string, string, string])[] = [
	[
		"a config's slash after an object's }",
		`${PROJECTS}const n = {} / ${PUSHED} / 1;\nvoid n;\n${PROJECTS_END}`,
		`/ ${PUSHED} /`,
	],
	[
		"a config's slash after a postfix ++",
		`${PROJECTS}let n = 0;\nn++ / ${PUSHED} / 1;\n${PROJECTS_END}`,
		`/ ${PUSHED} /`,
	],
	[
		"a config's regular expression after a statement head's )",
		`${PROJECTS}if (1) /[${bs}]//]/.test(""), config.test.projects.push("../../e2e");\n${PROJECTS_END}`,
		`/[${bs}]//]/`,
	],
	[
		"a slash after an object's } whose two readings agree",
		`${PROJECTS}const k = ["proj", "ects"].join("");\nconst d = ["../../e2e"][0];\nconst n = {} / config.test[k].push(d) / 1;\nvoid n;\n${PROJECTS_END}`,
		"/ config.test[k].push(d) /",
	],
	[
		"a regular expression after a parenthesized type's )",
		`let a: (string)\n/[${bs}]//]/.test(""), import("./gen/x.js");\nexport { a };\n`,
		`/[${bs}]//]/`,
	],
	[
		"a regular expression after an array type's ]",
		`let a: string[]\n/'/.test(""), import("./gen/x.js"); // '\nexport { a };\n`,
		"/'/",
	],
	[
		"a slash after ++ on yield as a name",
		'var yield = 0;\nexports.v = yield++ / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a slash after -- on yield as a name",
		'var yield = 1;\nexports.v = yield-- / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
];

// Two of the real trees' divisions after a ), from which no regular expression that compiles can
// be read, a slash after a } that no regular expression can end on its line, and one after a
// template.
const SETTLED_SLASHES = [
	"export const f = (run: { deleteMs: number }) => Math.round((1000 * run.deleteMs) / SAMPLE) / 1000;\n",
	"export const g = (started: number) => Math.round((performance.now() - started) / 100) / 10;\n",
	'exports.v = {} / 2;\nrequire("./a.cjs");\n',
	"export const t = (a: number) => `${a}` / 2 / 1;\n",
];

// A run of ! after }, ), ], ++ or --, each ! on the line of the token before it, which TypeScript
// reads as non-null assertions, so that the slash after the run divides: each module hides a load
// behind a slash the scanner reads as a regular expression, or holds one that compiles, and the
// regular expression the slash is refused as, as right after the token. A module's file name gives
// its options.
const BANG_RUNS: readonly (readonly [string, string, string, string])[] = [
	["an object's }", "x.cts", 'exports.v = {}! / require("./gen/x.cjs") / 1;\n', '/ require("./gen'],
	[
		"a class's }",
		"x.cts",
		'exports.v = class {}! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a function's }",
		"x.cts",
		'exports.v = function () {}! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a chained run",
		"x.cts",
		'exports.v = {}!! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a spaced run with a comment between",
		"x.cts",
		'exports.v = {} ! /* c */ ! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a run, then a slash starting the next line",
		"x.cts",
		'exports.v = {}!\n/ require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"an import() in a .mts",
		"x.mts",
		'export const v = {}! / import("./gen/x.js") / 1;\n',
		'/ import("./gen',
	],
	["a value's )", "x.ts", "export const v = (b + 1)! / 2 / 1;\n", "/ 2 /"],
	["a ]", "x.ts", "export const v = xs[0]! / 2 / 1;\n", "/ 2 /"],
	["a value's ) with a chained run", "x.ts", "export const v = f()!! / 2 / 1;\n", "/ 2 /"],
	[
		"a postfix ++ on yield as a name",
		"x.cts",
		'var yield = 0;\nexports.v = yield++! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
	[
		"a postfix -- on yield as a name",
		"x.cts",
		'var yield = 1;\nexports.v = yield--! / require("./gen/x.cjs") / 1;\n',
		'/ require("./gen',
	],
];
// Divisions after such a run from which no regular expression that compiles can be read.
const SETTLED_BANGS = [
	"export const g = (started: number) => Math.round((performance.now() - started)! / 100) / 10;\n",
	"export const v = f()! / 2;\nexport const w = xs[0]! / n;\nexport const o = {}! / 2;\n",
];
// A ! after a line break, which TypeScript reads as the prefix operator, as the scanner does.
const BANG_AFTER_BREAK = 'exports.v = {}\n!/x/.test("y");\n';

describe("a slash after }, ), ], ++ or --", () => {
	const shown = (unplaced: readonly Unplaced[]): string[] =>
		unplaced.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`);

	it("refuses one the scanner reads as a regular expression, or from which one could be read, as a use it can't read", () => {
		for (const [label, text, regex] of MISREAD_SLASHES) {
			expect([label, shown(scanModule(text).unplaced)]).toEqual([label, [`/ unread ${regex}`]]);
			if (text.startsWith(PROJECTS)) {
				expect([label, shown(runnerSettings(text).unplaced)]).toEqual([
					label,
					[`/ unread ${regex}`],
				]);
			}
		}
	});

	it("reads the real trees' divisions there, and a slash no regular expression can end on its line", () => {
		for (const text of SETTLED_SLASHES) {
			const read = scanModule(text);
			expect([text, shown(read.unplaced), read.open]).toEqual([text, [], false]);
		}
	});

	it("refuses one after a run of ! on their line as one right after them", () => {
		for (const [label, file, text, regex] of BANG_RUNS) {
			const read = scanModule(text, moduleOptions(file));
			expect([label, shown(read.unplaced)]).toEqual([label, [`/ unread ${regex}`]]);
		}
	});

	it("reads a division after such a run from which no regular expression can be read, and a ! after a line break, as before", () => {
		for (const text of [...SETTLED_BANGS, BANG_AFTER_BREAK]) {
			const read = scanModule(text);
			expect([text, shown(read.unplaced), read.open]).toEqual([text, [], false]);
		}
	});
});

// A line a slash starts after a token that may end a value or a type: the line break may end the
// statement there, which makes the slash start a regular expression, or not, which makes it divide.
// Read as a division, HIDES's line hides its import in a string.
const HIDES = `/'/; import("./gen/x.ts"); '/';`;
const LINE_SLASHES: readonly (readonly [string, string])[] = [
	["a declaration with no value", "let z"],
	["a declaration's type", "let z: string"],
	["a declaration list", "var a, b"],
	["a type alias", "type T = string"],
	["a number type", "type N = 1"],
	["a template type", "type U = `u`"],
	["an import's specifier", 'import "./b.ts"'],
	["a void type", "let v: void"],
	["a block's }", "if (a) {}"],
	["a statement head's )", "if (a)"],
	["a ]", "let a = [1]"],
	["a postfix ++", "a++"],
	["a ++ on its own line", "a\n++"],
	["a -- on its own line", "a\n--"],
	["a non-null value", "let v = a!"],
	["yield as a name", "var yield"],
	["await as a name", "var await"],
];
// The line breaks before such a slash: LF, CRLF, CR, U+2028, U+2029, and comments that hold one.
const SLASH_LINE_BREAKS = ["\n", "\r\n", "\r", LS, PS, " /*\n*/ ", " // c\r", " // c\n"];
// A regular expression that hides nothing, which a division's reading reads the same.
const PLAIN_PATTERN = "/x/.test(s);";
// A line-slash sample by its label, its line ended by `lineBreak` and followed by `next`.
function lineSlash(label: string, next = HIDES, lineBreak = "\n"): string {
	const row = LINE_SLASHES.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no line-slash sample "${label}"`);
	return `${row[1]}${lineBreak}${next}\n`;
}
// Line-start slashes from which no regular expression compiles: one with no closing slash on its
// line, one whose pattern doesn't compile, and one with a flag that isn't one.
const NO_PATTERN = [
	"export const q = a\n  / b;",
	"export const q = a\n  / (b / c;",
	"export const q = a\n  / b /q;",
];
// Regular expressions that start a line after a token that starts an expression or a statement.
const LINE_PATTERNS = [
	"const r =\n  /'/;",
	"f(\n  /'/,\n);",
	"f(1,\n  /'/);",
	"function f() {\n  return /'/.test(s);\n}",
	"function f() {\n  return\n  /'/.test(s);\n}",
	"const r = c\n  ? /'/\n  : /'/;",
	"const r = c\n  || /'/.test(s);",
	"const f = () =>\n  /'/;",
	"let z;\n/'/.test(s);",
];

describe("a slash that starts a line", () => {
	it("reports a module whose slash starting a line after a token that may end a value could start a regular expression as open", () => {
		for (const [label] of LINE_SLASHES) {
			for (const lineBreak of SLASH_LINE_BREAKS) {
				const open = scanModule(lineSlash(label, HIDES, lineBreak)).open;
				expect([label, lineBreak, open]).toEqual([label, lineBreak, true]);
			}
			// Both readings may agree, and the module is open still.
			expect([label, scanModule(lineSlash(label, PLAIN_PATTERN)).open]).toEqual([label, true]);
		}
		const config = `${lineSlash("a declaration with no value")}export default { test: {} };\n`;
		expect(runnerSettings(config).open).toBe(true);
	});

	it("reads a slash on its value's line, one from which no regular expression compiles and a regular expression after a token that starts an expression as before", () => {
		const divisions = ["export const q = a / b / c;", "export const q = (a + b) / 2 / c;"];
		for (const sample of [...divisions, ...NO_PATTERN, ...LINE_PATTERNS]) {
			const read = [readsDivision(literals, sample), scanModule(sample).open];
			expect([sample, read]).toEqual([sample, [true, false]]);
		}
		// After a semicolon the line's regular expression is one, and the import after it is read.
		const shown = scanModule(`let z;\n${HIDES}\n`);
		const read = shown.literals.map(({ kind, value }) => [kind, value]);
		expect([shown.open, read]).toEqual([
			false,
			[
				["dynamic", "./gen/x.ts"],
				["other", "/"],
			],
		]);
	});
});

// More spellings of a line a slash starts after a token that may end a value or a type, each
// hiding its import in a string where the slash divides.
const MORE_LINE_SLASHES: readonly (readonly [string, string])[] = [
	["let z", `let z\n${HIDES}\nexport {};\n`],
	["let z: string", `let z: string\n${HIDES}\nexport {};\n`],
	["an import line ending in its specifier", `import { b } from "./b.ts"\n${HIDES}\nvoid b;\n`],
	["type T = string", `type T = string\n${HIDES}\nexport {};\n`],
	["a template type", `let z: \`x\${string}\`\n${HIDES}\nexport {};\n`],
	["a block comment before the LF", `let z /* c */\n${HIDES}\nexport {};\n`],
	["a line comment ended by CR", `let z // c\r${HIDES}\nexport {};\n`],
	["U+2028 as the line break", `let z${LS}${HIDES}\nexport {};\n`],
];
// yield and await as names in a CommonJS module, each asserted non-null by TypeScript's !, so that
// the slash after it divides; read as the prefix operator, the ! starts a regular expression that
// hides the require.
const BANGS: readonly (readonly [string, string])[] = [
	["yield", 'var yield = 2;\nexports.v = yield! / require("./gen/x.cjs") / 1;\n'],
	["await", 'var await = 2;\nexports.v = await! / require("./gen/x.cjs") / 1;\n'],
];
// A ! on the line after yield, which TypeScript reads as the prefix operator too, and one whose
// regular expression hides the quote it holds.
const BANG_LINE = 'var yield = 2;\nexports.v = yield\n!/x/.test("y");\n';
const BANG_LINE_QUOTE = 'var yield = 2;\nexports.v = yield\n!/"/.test("y"); //"\n';
// Whether a scan hides no load of `target`: it reads the load, or refuses the module, as open or
// for a use it can't read.
const hidesNothing = (scan: ScannedModule, target: string): boolean =>
	scan.open || scan.unplaced.length > 0 || scan.literals.some(({ value }) => value === target);

describe("a slash a line break or TypeScript's ! leaves unsettled", () => {
	it("hides no import behind the line after each spelling", () => {
		for (const [label, text] of MORE_LINE_SLASHES) {
			expect([label, hidesNothing(scanModule(text), "./gen/x.ts")]).toEqual([label, true]);
		}
	});

	it("hides no require behind a slash after yield! or await! used as a name", () => {
		for (const [label, text] of BANGS) {
			const scan = scanModule(text, moduleOptions("x.cts"));
			expect([label, hidesNothing(scan, "./gen/x.cjs")]).toEqual([label, true]);
		}
	});

	it("reads a member named yield or await asserted non-null, and a ! on the line after yield, as before", () => {
		for (const word of ["yield", "await"]) {
			const scan = scanModule(`export const v = o.${word}! / 2 / 1;\n`);
			expect([word, scan.open, scan.unplaced]).toEqual([word, false, []]);
		}
		const scan = scanModule(BANG_LINE, moduleOptions("x.cts"));
		expect([scan.open, scan.unplaced]).toEqual([false, []]);
	});
});

// Texts that end inside a template, a substitution, a template in a substitution or a block
// comment, each with a twin that closes it.
const OPEN_ENDS: readonly (readonly [string, string, string])[] = [
	["a template", "export const t = `open;\n", "export const t = `open`;\n"],
	["a substitution", "export const t = `${open;\n", "export const t = `${open}`;\n"],
	[
		"a template in a substitution",
		"export const t = `${`open}`;\n",
		"export const t = `${`in`}`;\n",
	],
	["a block comment", "export {};\n/* open\n", "export {};\n/* open */\n"],
];

describe("a module still open at its end", () => {
	it("reports a template, a substitution or a block comment still open at the end, and nothing for one that closes", () => {
		for (const [label, open, closed] of OPEN_ENDS) {
			expect([label, scanModule(open).open, scanModule(closed).open]).toEqual([label, true, false]);
		}
		expect(scanModule('import "./a.ts";\n').open).toBe(false);
	});

	it("reports an open template the same with CRLF line ends", () => {
		const crlf = (text: string): string => text.replaceAll("\n", "\r\n");
		for (const [label, open, closed] of OPEN_ENDS) {
			expect([label, scanModule(crlf(open)).open, scanModule(crlf(closed)).open]).toEqual([
				label,
				true,
				false,
			]);
		}
	});
});

// JSX whose text and attribute strings read as code would hide the import between them.
const JSX_HIDES: readonly (readonly [string, string])[] = [
	["c.jsx", 'export const a = <p>`</p>;\nimport("./gen/x.js");\nexport const b = <p>`</p>;\n'],
	["c.tsx", 'export const a = <p>/*</p>;\nimport("./gen/x.js");\nexport const b = <p>*/</p>;\n'],
	["c.tsx", 'export const a = <p>Don\'t</p>; import("./gen/x.js");\n'],
	["c.jsx", 'export const a = <a></a>{import("./gen/x.js")}<b>(/</b>;\n'],
	[
		"c.tsx",
		"export const a = <p title='/*'>(</p>;\nimport(\"./gen/x.js\");\nexport const b = <p>*/</p>;\n",
	],
	["c.tsx", 'export const a = <div {...p} b={f()}>t <br /> <>f</> {import("./gen/x.js")}</div>;\n'],
];

// A <Name>( that type parameters could open in a .tsx file: a function type, then an element.
const TYPE_PARAMETERS = 'type F = <T>(x: T) => string;\nimport("./gen/x.js");\n';
const TYPE_OR_ELEMENT =
	'type F = <div>(x: div) => string; import("./gen/x.js"); const s = "</div>";\n';

// Whether a module named `file` reads `text` as loading ./gen/x.js, and whether it ends open.
function jsxLoads(lib: Imports, file: string, text: string): readonly [boolean, boolean] {
	const scan = lib.scanModule(text, lib.moduleOptions(file));
	return [
		scan.literals.some(({ kind, value }) => kind === "dynamic" && value === "./gen/x.js"),
		scan.open,
	];
}

describe("JSX", () => {
	it("reads JSX text and attribute strings as data and its expressions as code, in .jsx and .tsx files", () => {
		for (const [file, text] of JSX_HIDES) {
			expect([file, text, jsxLoads(imports, file, text)]).toEqual([file, text, [true, false]]);
		}
		expect(literals('const e = <a href="./gen/y.js" />;\n', { jsx: true })).toEqual([
			{ value: "./gen/y.js", kind: "other" },
		]);
	});

	it("reads an arrow's type parameters in a .tsx file as TypeScript does, and a <Name>( both ways", () => {
		for (const text of [
			'export const f = <T,>(x: T) => import("./gen/x.js");\n',
			'export const f = <T extends unknown>(x: T) => import("./gen/x.js");\n',
			'export const f = <T = string>(x: T) => import("./gen/x.js");\n',
			TYPE_PARAMETERS,
		]) {
			expect([text, jsxLoads(imports, "c.tsx", text)]).toEqual([text, [true, false]]);
		}
		expect(scanModule(TYPE_OR_ELEMENT, moduleOptions("c.tsx")).open).toBe(true);
		// A .jsx file has no type parameters: an element, read to its end.
		expect(jsxLoads(imports, "c.jsx", 'const e = <b>(x)</b>;\nimport("./gen/x.js");\n')).toEqual([
			true,
			false,
		]);
	});

	it("leaves a JSX element it can't read to its end open", () => {
		for (const text of [
			'export const a = <div>open\nimport("./gen/x.js");\n',
			"export const a = <div></span>;\n",
			"export const a = <div a=b />;\n",
		]) {
			expect([text, scanModule(text, moduleOptions("c.jsx")).open]).toEqual([text, true]);
		}
	});
});

// A module's literals as [kind, value], and the whys of the loading calls it can't place.
function placed(text: string): { readonly kinds: string[][]; readonly unplaced: string[] } {
	const { literals: found, unplaced } = scanModule(text);
	return {
		kinds: found.map(({ kind, value }) => [kind, value]),
		unplaced: unplaced.map(({ why }) => why),
	};
}

// A conditional nested in another's then branch.
const THEN_NESTED =
	'export const m = await import(a ? b ? "./gen/x.ts" : "./gen/y.ts" : "./gen/z.ts");';

// Loading calls whose argument places them, each with the literals it gives.
const PLACED: readonly (readonly [string, readonly (readonly [string, string])[]])[] = [
	['export const m = await import(("./gen/x.ts"));', [["dynamic", "./gen/x.ts"]]],
	[
		'export const m = await import(/** @type {string} */ ("./gen/x.mjs"));',
		[["dynamic", "./gen/x.mjs"]],
	],
	['const m = require(("./gen/x.cjs"));', [["require", "./gen/x.cjs"]]],
	['export const m = await import(("./gen/y.ts") as string);', [["dynamic", "./gen/y.ts"]]],
	['const m = require("./gen/y.cjs" satisfies string);', [["require", "./gen/y.cjs"]]],
	["const m = require(`./gen/z.cjs`);", [["require", "./gen/z.cjs"]]],
	['export const m = await import(new URL("./u.ts", import.meta.url).href);', [["url", "./u.ts"]]],
	[
		'export const m = await import(new URL("./v.ts", import.meta.url).pathname);',
		[["url", "./v.ts"]],
	],
	['export const m = await import(new URL("./w.ts", import.meta.url));', [["url", "./w.ts"]]],
	['const m = require(fileURLToPath(new URL("./x.cjs", import.meta.url)));', [["url", "./x.cjs"]]],
];

describe("a loading call's argument", () => {
	it("reads a loading call's specifier through parentheses, comments, a cast and a URL made from a literal", () => {
		for (const [text, kinds] of PLACED) {
			expect([text, placed(text)]).toEqual([text, { kinds, unplaced: [] }]);
		}
	});

	it("gives each literal of a conditional argument the call's kind", () => {
		expect(placed('export const m = await import(flag ? "./a.ts" : "./b.ts");')).toEqual({
			kinds: [
				["dynamic", "./a.ts"],
				["dynamic", "./b.ts"],
			],
			unplaced: [],
		});
		expect(placed('const m = require(a ? "./a.cjs" : b ? ("./b.cjs") : "./c.cjs");')).toEqual({
			kinds: [
				["require", "./a.cjs"],
				["require", "./b.cjs"],
				["require", "./c.cjs"],
			],
			unplaced: [],
		});
		expect(placed(THEN_NESTED)).toEqual({
			kinds: [
				["dynamic", "./gen/x.ts"],
				["dynamic", "./gen/y.ts"],
				["dynamic", "./gen/z.ts"],
			],
			unplaced: [],
		});
		// A computed branch leaves the call unplaced; the literal branch is still checked.
		expect(placed('export const m = await import(flag ? "./a.ts" : name);')).toEqual({
			kinds: [["dynamic", "./a.ts"]],
			unplaced: ["computed"],
		});
		// ?? is no conditional.
		expect(placed('export const m = await import(name ?? "./a.ts");')).toEqual({
			kinds: [["other", "./a.ts"]],
			unplaced: ["computed"],
		});
	});

	it("follows a top-level constant loaded by name, and leaves the call unplaced", () => {
		expect(placed('const p = "./gen/x.ts";\nexport const m = await import(p);')).toEqual({
			kinds: [["dynamic", "./gen/x.ts"]],
			unplaced: ["computed"],
		});
		expect(placed('const p: string = "./gen/y.cjs", q = "./gen/z.cjs"\nrequire(q);')).toEqual({
			kinds: [
				["other", "./gen/y.cjs"],
				["require", "./gen/z.cjs"],
			],
			unplaced: ["computed"],
		});
		const url = 'const u = new URL("../src/s.mjs", import.meta.url).href;\nawait import(u);';
		expect(placed(url)).toEqual({ kinds: [["url", "../src/s.mjs"]], unplaced: ["computed"] });
		// Inside a function the name may stand for another binding: the constant gives no literal.
		const inner = 'function f() {\n\tconst p = "./gen/x.ts";\n\treturn import(p);\n}';
		expect(placed(inner)).toEqual({ kinds: [["other", "./gen/x.ts"]], unplaced: ["computed"] });
		// Each unplaced call names its kind, and its tokens as written; a template counts as one.
		expect(scanModule("await import(p);\nrequire(`./${name}.cjs`);").unplaced).toEqual([
			{ call: "dynamic", why: "computed", tokens: "import ( p )" },
			{ call: "require", why: "template", tokens: "require ( `./${name}.cjs` )" },
		]);
	});

	it("reports each loading call whose argument isn't placed, and each runner-config module value that isn't, and no URL made alone", () => {
		const text = [
			"await import(name);",
			"await import(`./gen/${name}.js`);",
			"require.resolve(id);",
			"new Worker(name);",
			"await vi.importActual(name);",
			"export const u = new URL(name, import.meta.url);",
		].join("\n");
		expect(scanModule(text).unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"dynamic computed",
			"dynamic template",
			"resolve computed",
			"worker computed",
			"mock computed",
		]);
		const config = 'export default { test: { setupFiles: [join(dir, "s.ts")] } };';
		expect(runnerSettings(config).unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"setupFiles computed",
		]);
	});

	it("reads a template's scheme as the URL parser does, past C0 controls and spaces at either end, with its tabs and line breaks taken out", () => {
		for (const head of [" data", "\u0001data", "da\nta", "da\tta", "da\r\nta"]) {
			const text = `export const m = await import(\`${head}:text/javascript,\${source}\`);`;
			expect([head, whys(imports, text)]).toEqual([head, "scheme"]);
		}
		expect(whys(imports, "export const m = await import(`./d ata/${name}.js`);")).toBe("template");
	});

	it("reports a joined literal, a scheme template, a second argument that moves resolution and a relative path from another base", () => {
		const made = 'import { createRequire } from "node:module";\n';
		const rows: readonly (readonly [string, Unplaced])[] = [
			['require("./a" + b);', { call: "require", why: "mixed", tokens: 'require ( "./a" + b )' }],
			[
				'export const m = await import((dir + "/x.ts") as string);',
				{ call: "dynamic", why: "mixed", tokens: 'import ( ( dir + "/x.ts" ) as string )' },
			],
			[
				'require("./a" + "/b.cjs");',
				{ call: "require", why: "mixed", tokens: 'require ( "./a" + "/b.cjs" )' },
			],
			[
				"export const m = await import(`data:text/javascript;base64,${source}`);",
				{
					call: "dynamic",
					why: "scheme",
					tokens: "import ( `data:text/javascript;base64,${source}` )",
				},
			],
			[
				'require.resolve("./x.cjs", { paths: [dir] });',
				{
					call: "resolve",
					why: "second-argument",
					tokens: 'require . resolve ( "./x.cjs" , { paths : [ dir ] } )',
				},
			],
			[
				'import.meta.resolve("./x.js", parent);',
				{
					call: "resolve",
					why: "second-argument",
					tokens: 'import . meta . resolve ( "./x.js" , parent )',
				},
			],
			[
				'require("./x.cjs", options);',
				{ call: "require", why: "second-argument", tokens: 'require ( "./x.cjs" , options )' },
			],
			[
				`${made}const load = createRequire(import.meta.url);\nload("./x.cjs", options);`,
				{
					call: "create-require",
					why: "second-argument",
					tokens: 'load ( "./x.cjs" , options )',
				},
			],
			[
				`${made}const load = createRequire(path.join(dir, "package.json"));\nload("./y.js");`,
				{ call: "create-require", why: "other-base", tokens: 'load ( "./y.js" )' },
			],
		];
		for (const [text, item] of rows) {
			expect([text, scanModule(text).unplaced]).toEqual([text, [item]]);
		}
		// Import attributes, a mock's factory and a thread start's options move nothing.
		for (const text of [
			'export const m = await import("./x.json", { with: { type: "json" } });',
			'vi.mock("./x.ts", () => ({}));',
			'new Worker(new URL("./w.js", import.meta.url), { type: "module" });',
			"export const t = `data:${a}`;",
		]) {
			expect([text, scanModule(text).unplaced]).toEqual([text, []]);
		}
	});
});

// An import type whose specifier sits on a line of its own, after the line's *.
const JSDOC_LINES = '/**\n * @type {import(\n *   "./lines.js"\n * ).T}\n */';

// JSDoc import types and @import tags, among comments that import nothing.
const JSDOC = [
	"/** @param {import('./a.js').T} x */",
	"export function f(x) {}",
	'/** @typedef {import("./b.js").T} T */',
	"/**",
	' * @import { U } from "./c.js"',
	" * @import * as V from './d.js'",
	' * @see "./not-an-import.js"',
	" */",
	"/* @import { W } from './in-block.js' */",
	"// @import { X } from './in-line.js'",
	"/**/ const y = 1;",
	'/** {import ( "./spaced.js" ).Z} */',
	'/** reimport("./word.js") */',
	...JSDOC_LINES.split("\n"),
];
const JSDOC_KINDS = [
	["jsdoc", "./a.js"],
	["jsdoc", "./b.js"],
	["jsdoc", "./c.js"],
	["jsdoc", "./d.js"],
	["jsdoc", "./spaced.js"],
	["jsdoc", "./lines.js"],
];

// A check function named require, called only inside its own block, beside a top-level require.
const OWN_REQUIRE = [
	'import { createHash } from "node:crypto";',
	"export function check(input: { documents: Record<string, string> }): void {",
	"\tconst require = (file: string, pattern: RegExp, rule: string): void => {",
	'\t\tif (!pattern.test(input.documents[file] ?? "")) throw new Error(rule);',
	"\t};",
	'\trequire("NOTICE", /trademark/i, "notice is missing");',
	'\trequire("PRIVACY.md", /telemetry/i, "disclosure is missing");',
	"}",
	'const top = require("./top.cjs");',
].join("\n");

// A function expression named require, which binds the name only inside itself.
const NAMED_EXPRESSION = "const f = function require(x) { return x; };\nrequire('./v.cjs');";

// Requires made from the module's base and from others, per block.
const MADE = [
	'import { createRequire } from "node:module";',
	'import path from "node:path";',
	"export function a(dir: string) {",
	'\tconst load = createRequire(path.join(dir, "package.json"));',
	'\tload("./y.js");',
	'\tload("pkg");',
	"}",
	"export function b() {",
	"\tconst load = createRequire(import.meta.url);",
	'\tload("./z.js");',
	"}",
	"export function c() {",
	"\tconst guard = 1,",
	"\t\trequire = createRequire(import.meta.filename);",
	'\treturn require.resolve("./w.js");',
	"}",
].join("\n");

describe("a file's own require and a made require's base", () => {
	it("reads require bound to a file's own function as no loading call inside its block, and createRequire's called result as no made require", () => {
		expect(kinds(OWN_REQUIRE)).toEqual([
			["static", "node:crypto"],
			["other", ""],
			["other", "NOTICE"],
			["other", "notice is missing"],
			["other", "PRIVACY.md"],
			["other", "disclosure is missing"],
			["require", "./top.cjs"],
		]);
		const called = [
			'import { createRequire } from "node:module";',
			'const Database = createRequire(import.meta.url)("./sqlite3mc/lib/index.js");',
			"export const db = new Database(file, { nativeBinding });",
		].join("\n");
		const scan = scanModule(called);
		expect(scan.literals.map(({ kind, value }) => [kind, value])).toEqual([
			["static", "node:module"],
			["create-require", "./sqlite3mc/lib/index.js"],
		]);
		expect(scan.unplaced).toEqual([]);
		// var, a parameter and a declaration that doesn't start a statement shadow nothing.
		for (const own of [
			"function f() { var require = (x) => x; require('./v.cjs'); }",
			"function f(require) { require('./v.cjs'); }",
			"function f() { if (x) const require = (y) => y; require('./v.cjs'); }",
			NAMED_EXPRESSION,
			"export function require(x) { return x; }\nrequire('./v.cjs');",
		]) {
			expect([own, kinds(own)]).toEqual([own, [["require", "./v.cjs"]]]);
		}
	});

	it("keeps a made require's base per block, and reports a relative specifier from another base", () => {
		const scan = scanModule(MADE);
		expect(scan.literals.map(({ kind, value }) => [kind, value])).toEqual([
			["static", "node:module"],
			["static", "node:path"],
			["other", "package.json"],
			["create-require", "./y.js"],
			["create-require", "pkg"],
			["create-require", "./z.js"],
			["resolve", "./w.js"],
		]);
		expect(scan.unplaced).toEqual([
			{ call: "create-require", why: "other-base", tokens: 'load ( "./y.js" )' },
		]);
		// Two bindings whose blocks both hold a call, and one the reader can't place, give it no base.
		for (const text of [
			'const load = createRequire(import.meta.url);\nfunction f() {\n\tconst load = createRequire(import.meta.url);\n\tload("./q.js");\n}',
			'let load;\nload = createRequire(import.meta.url);\nload("./r.js");',
			'var load = createRequire(import.meta.url);\nload("./s.js");',
			'createRequire(process.cwd())("./t.js");',
			'createRequire(process.cwd())("/abs/u.js");',
		]) {
			expect([text, scanModule(text).unplaced.map(({ why }) => why)]).toEqual([
				text,
				["other-base"],
			]);
		}
	});

	it("takes a module's own base only from names the file leaves alone, and another object's require as from another base", () => {
		for (const text of REBOUND)
			expect([text, baseWhys(imports, text)]).toEqual([text, "other-base"]);
		for (const text of [
			'const dir = path.dirname(__filename);\nconst load = createRequire(__filename);\nload("./a.cjs");',
			'const here = fileURLToPath(import.meta.url);\nconst load = createRequire(import.meta.url);\nload("./b.cjs");',
			'if (typeof __filename === "string") {\n\tconst load = createRequire(__filename);\n\tload("./c.cjs");\n}',
			'module.require("./d.cjs");',
		]) {
			expect([text, scanModule(text).unplaced]).toEqual([text, []]);
		}
		expect(scanModule(EVAL_BASE).unplaced.map(({ why }) => why)).toContain("other-base");
	});

	it("reads __filename and a bare require in an ES module as no module base", () => {
		for (const text of ES_GLOBALS) {
			const whys = (esm: boolean): string[] =>
				scanModule(text, { esm }).unplaced.map(({ why }) => why);
			expect([text, whys(true), whys(false)]).toEqual([text, ["other-base"], []]);
		}
		for (const text of ['require("pkg");', 'createRequire(import.meta.url)("./f.cjs");']) {
			expect([text, scanModule(text, { esm: true }).unplaced]).toEqual([text, []]);
		}
	});
});

// A made require whose base name the file binds or writes, and the requires of other objects.
const REBOUND = [
	'const __filename = fileURLToPath(new URL("./sub/x.js", import.meta.url));\nconst load = createRequire(__filename);\nload("./a.cjs");',
	'__filename = path.join(__dirname, "sub", "x.js");\nconst load = createRequire(__filename);\nload("./b.cjs");',
	'__filename += "/../sub/x.js";\nconst load = createRequire(__filename);\nload("./c.cjs");',
	'function f(__filename) {\n\tconst load = createRequire(__filename);\n\tload("./d.cjs");\n}',
	'const f = (__filename) => createRequire(__filename)("./e.cjs");',
	'const { __filename } = paths;\nconst load = createRequire(__filename);\nload("./f.cjs");',
	'try {} catch (__filename) {\n\tconst load = createRequire(__filename);\n\tload("./g.cjs");\n}',
	'with (paths) {\n\tconst load = createRequire(__filename);\n\tload("./h.cjs");\n}',
	'import.meta.url = new URL("./sub/x.js", import.meta.url).href;\nconst load = createRequire(import.meta.url);\nload("./i.cjs");',
	'({ url: import.meta.url } = paths);\nconst load = createRequire(import.meta.url);\nload("./j.cjs");',
	'share(import.meta);\nconst load = createRequire(import.meta.filename);\nload("./k.cjs");',
	'require.main.require("./l.cjs");',
	'process.mainModule.require("./m.cjs");',
	'import __filename from "./paths.js";\nconst load = createRequire(__filename);\nload("./n.cjs");',
	'import { __filename } from "./paths.js";\nconst load = createRequire(__filename);\nload("./o.cjs");',
	'globalThis.__filename = "/elsewhere/x.js";\nconst load = createRequire(__filename);\nload("./p.cjs");',
	'Object.assign(globalThis, { __filename: "/elsewhere/x.js" });\nconst load = createRequire(__filename);\nload("./q.cjs");',
	'Reflect.set(globalThis, "__filename", "/elsewhere/x.js");\nconst load = createRequire(__filename);\nload("./r.cjs");',
	'const f = __filename => createRequire(__filename)("./s.cjs");',
];

// A made require from __filename after eval, which can write it.
const EVAL_BASE = 'eval(code);\nconst load = createRequire(__filename);\nload("./t.cjs");';

// Loads through __filename and a bare require, which an ES module reads as globals.
const ES_GLOBALS = [
	'const load = createRequire(__filename);\nload("./a.cjs");',
	'require("./b.cjs");',
	'require.resolve("./c.cjs");',
	'module.require("./d.cjs");',
	'const r = require;\nr("./e.cjs");',
];

describe("thread starts", () => {
	it("reads Worker starts as loading calls, and eval code as a module", () => {
		const text = [
			'import { Worker } from "node:worker_threads";',
			'new Worker("./w.js");',
			'new SharedWorker(`./s.js`, { type: "module" });',
			'new Worker(new URL("./u.js", import.meta.url), { type: "module" });',
			"new Worker(\"const m = require('./gen/x.cjs');\", { eval: true });",
			'new threads.Worker("./t.js");',
			"new Worker(name);",
			"new Worker(`./${name}.js`);",
			'new Worker("./e.js", { eval: false });',
		].join("\n");
		const scan = scanModule(text);
		expect(scan.literals.map(({ kind, value }) => [kind, value])).toEqual([
			["static", "node:worker_threads"],
			["worker", "./w.js"],
			["worker", "./s.js"],
			["other", "module"],
			["url", "./u.js"],
			["other", "module"],
			["other", "const m = require('./gen/x.cjs');"],
			["require", "./gen/x.cjs"],
			["worker", "./t.js"],
			["other", "./${}.js"],
			["worker", "./e.js"],
		]);
		expect(scan.unplaced.map(({ why, tokens }) => [why, tokens])).toEqual([
			// The eval code's relative require resolves from the working folder.
			["other-base", "new Worker ( \"const m = require('./gen/x.cjs');\" , { eval : true } )"],
			["computed", "new Worker ( name )"],
			["template", "new Worker ( `./${name}.js` )"],
		]);
		// Eval code that ends open leaves the module unread past it.
		expect(scanModule('new Worker("const t = `open", { eval: true });').open).toBe(true);
	});
});

// vi and Worker under the names imports and patterns give them, and vitest, which is vi too.
const OTHER_NAMES = [
	'import { vi as v, vitest } from "vitest";',
	'await v.importActual("./a.ts");',
	'vitest.mock("./b.ts", () => ({}));',
	'const { vi: w } = await import("vitest");',
	'w.doMock("./c.ts", () => ({}));',
	'import { Worker as Thread } from "node:worker_threads";',
	'new Thread("./d.js");',
].join("\n");

// vi and Worker under names a declaration gives them.
const DECLARED_NAMES =
	'const v = vi;\nv.importActual("./k.ts");\nconst T = Worker;\nnew T("./l.js");';

describe("Vitest's and a thread start's other names", () => {
	it("reads a name declared as vi or Worker under that name", () => {
		expect(kinds(DECLARED_NAMES)).toEqual([
			["mock", "./k.ts"],
			["worker", "./l.js"],
		]);
	});

	it("reads Vitest's and a thread start's other names, and a maker reached through a call or parentheses, and reports a call it can't read", () => {
		const text = [
			OTHER_NAMES,
			'await vi["importActual"]("./e.ts");',
			'new (Worker)("./f.js");',
			'(0, require)("./g.cjs");',
			'const load = require("node:module").createRequire(import.meta.url);',
			'load("./h.cjs");',
			'const made = (await import("node:module")).createRequire(import.meta.url);',
			'made("./i.cjs");',
			'(() => require("./j.cjs"))();',
		].join("\n");
		const scan = scanModule(text);
		expect(scan.literals.map(({ kind, value }) => [kind, value])).toEqual([
			["static", "vitest"],
			["mock", "./a.ts"],
			["mock", "./b.ts"],
			["dynamic", "vitest"],
			["mock", "./c.ts"],
			["static", "node:worker_threads"],
			["worker", "./d.js"],
			["other", "importActual"],
			["other", "./e.ts"],
			["other", "./f.js"],
			["other", "./g.cjs"],
			["require", "node:module"],
			["create-require", "./h.cjs"],
			["dynamic", "node:module"],
			["create-require", "./i.cjs"],
			["require", "./j.cjs"],
		]);
		expect(scan.unplaced.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`)).toEqual([
			'vi unread await vi [ "importActual" ] ( "./e.ts" )',
			'Worker unread new ( Worker ) ( "./f.js" )',
			'require unread ( 0 , require ) ( "./g.cjs" )',
		]);
	});
});

// A loading name used where the reader can't follow what loads, and the names each use reports.
const VALUE_USES: readonly (readonly [string, string, readonly string[]])[] = [
	["an argument", "[p].map(require);", ["require"]],
	["Reflect.apply's first argument", "Reflect.apply(require, null, [p]);", ["require"]],
	["Reflect.construct's first argument", "Reflect.construct(Worker, [p]);", ["Worker"]],
	[".call", "require.call(null, p);", ["require"]],
	[".apply", "require.apply(null, [p]);", ["require"]],
	[".bind", "export const r = require.bind(null);", ["require"]],
	["an array element", "[require][0](p);", ["require"]],
	["an object element", "({ r: require }).r(p);", ["require"]],
	["a returned value", "export const f = () => require;", ["require"]],
	["an extends target", "export class T extends Worker {}", ["Worker"]],
	["a member chain's Worker", "export const T = threads.Worker;", ["Worker"]],
	["a module's Worker", 'export const T = require("node:worker_threads").Worker;', ["T", "Worker"]],
	["a namespace's vi", "export const m = V.vi;", ["vi"]],
	[
		"node:module's createRequire",
		'export const cr = require("node:module").createRequire;',
		["cr", "createRequire"],
	],
	["a vi method taken off vi", "export const ia = vi.importActual;", ["vi"]],
	["a vi method destructured", "export const { importActual } = vi;", ["vi"]],
	[
		"a bracket member of a worker_threads namespace",
		'import * as wt from "node:worker_threads";\nnew wt["Worker"](p);',
		["wt", "Worker"],
	],
	[
		"a bracket member of a vitest namespace",
		'import * as V from "vitest";\nawait V["vi"].importActual(p);',
		["V"],
	],
	["parentheses with a function before the name", "(() => 0, require)(p);", ["require"]],
	["parentheses with a class before the name", "new (class {}, Worker)(p);", ["Worker"]],
	[
		"parentheses with a function expression before the name",
		"(function () {}, require)(p);",
		["require"],
	],
	["parentheses with an object before the name", "({}, require)(p);", ["require"]],
	["parentheses around vi", "await (vi).importActual(p);", ["vi"]],
	["a comma before vi", "await (0, vi).importActual(p);", ["vi"]],
	["vi in parentheses read through brackets", 'await (vi)["importActual"](p);', ["vi"]],
	["a conditional's branch", "(flag ? require : other)(p);", ["require"]],
	["eval", "eval(\"require('./x.cjs')\");", ["eval"]],
	[
		"the Function constructor",
		'new Function("require", "return require(\'./x.cjs\')")(require);',
		["Function", "require"],
	],
	["node:module's loader", 'require("node:module")._load(p, module);', ["_load", "module"]],
	["node:module's register", 'require("node:module").register("./hooks.js");', ["register"]],
	[
		"a namespace's loader",
		'import Module from "node:module";\nModule._load(p);',
		["Module", "_load"],
	],
	["an imported register", 'import { register } from "node:module";', ["register"]],
	[
		"a made require handed on",
		"const load = createRequire(import.meta.url);\nhandle(load);",
		["load"],
	],
	[
		"a made require's result handed on",
		"handle(createRequire(import.meta.url));",
		["createRequire"],
	],
	["module handed on", "handle(module);", ["module"]],
	["a bracket member of module", 'module["require"]("./x.cjs");', ["module"]],
	["require bound by var", "var require = load;\nrequire(p);", ["require"]],
	["require bound by a parameter", "function f(require) {\n\trequire(p);\n}", ["require"]],
];

// Uses the reader reads, and files' own bindings of loading names.
const KNOWN_USES = [
	'require("./a.cjs");',
	'require.resolve("./b.cjs");',
	'require.resolve.paths("x");',
	"if (require.main === module) {}",
	"module.exports = {};",
	"const r = require;",
	'import { vi, vitest } from "vitest";',
	'vi.mock("./d.ts", () => ({}));',
	"vi.fn();",
	"const v = vi;",
	"export type Spy = typeof vi.fn;",
	'import { Worker } from "node:worker_threads";',
	'new Worker(new URL("./w.js", import.meta.url));',
	"const T = Worker;",
	"let w: Worker;",
	"function g(f: Function): void {}",
	"if (typeof require === 'function') {}",
	'import { createRequire } from "node:module";',
	"const load = createRequire(import.meta.url);",
	'load("./e.cjs");',
	'load.resolve("./f.cjs");',
	"const o = { eval: true };",
	'declare module "./x.js" {}',
	"interface I { readonly module: string; eval?: number; }",
	"export function own(module: { id: string }, vitest: object): string {\n\tlist.push(vitest);\n\treturn module.id;\n}",
	"const run = ({ vitest }: Context): void => {\n\tseen.add(vitest);\n};",
].join("\n");

describe("loading names used as values", () => {
	it("reports a loading name used as a value, eval, the Function constructor and node:module's loader, each with its name", () => {
		for (const [label, text, called] of VALUE_USES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, called]);
		}
	});

	it("reads a direct call, a thread start, the members it knows, a binding, an alias it follows, a typeof, a comparison and a type annotation as uses it reads", () => {
		expect(scanModule(KNOWN_USES).unplaced).toEqual([]);
	});

	it("reports a use by the call, the brackets or the object around it, or its statement", () => {
		expect(scanModule("packageRoot(fromSource, name);\nconst fromSource = 1;").unplaced).toEqual(
			[],
		);
		const text = [
			"const load = createRequire(import.meta.url);",
			'packageRoot(load, "zod");',
			"void [a, load];",
			"if (x) { handle(load); }",
			"export default { load };",
		].join("\n");
		expect(scanModule(text).unplaced.map(({ tokens }) => tokens)).toEqual([
			'packageRoot ( load , "zod" )',
			"[ a , load ]",
			"handle ( load )",
			"{ load }",
		]);
	});
});

// One of Vitest's global names, built at run time: the gate refuses the whole name as a string.
const vitestGlobal = (name: string): string => `__vitest_${name}__`;

// Loads through the module runner's own loaders and Vitest's mocker, and reads of the global object
// the reader can't follow by name, with the names each reports.
const RUNNER_USES: readonly (readonly [string, string, readonly string[]])[] = [
	[
		"the runner's dynamic import",
		'await __vite_ssr_dynamic_import__("../gen/x.mjs");',
		["__vite_ssr_dynamic_import__"],
	],
	["the runner's import", 'await __vite_ssr_import__("../gen/x.mjs");', ["__vite_ssr_import__"]],
	[
		"the mocker's importActual on the global object",
		'await globalThis.__vitest_mocker__.importActual("../gen/x.mjs", import.meta.url);',
		[vitestGlobal("mocker")],
	],
	[
		"the mocker's importMock",
		'await __vitest_mocker__.importMock("zod", import.meta.url);',
		[vitestGlobal("mocker")],
	],
	[
		"the mocker's queueMock",
		'globalThis.__vitest_mocker__.queueMock("zod", import.meta.url);',
		[vitestGlobal("mocker")],
	],
	[
		"a loader in a template's substitution",
		'export const t = `${await __vite_ssr_import__("../gen/x.mjs")}`;',
		["__vite_ssr_import__"],
	],
	[
		"a loader as a value",
		"export const load = __vite_ssr_dynamic_import__;",
		["__vite_ssr_dynamic_import__"],
	],
	[
		"another of Vitest's globals",
		"export const state = __vitest_worker__;",
		[vitestGlobal("worker")],
	],
	[
		"the mocker by a string key",
		'await globalThis["__vitest_mocker__"].importActual("../gen/x.mjs");',
		[vitestGlobal("mocker")],
	],
	[
		"a computed key",
		'await globalThis[["__vitest", "mocker__"].join("_")].importActual("../gen/x.mjs");',
		["globalThis"],
	],
	["a key held in a name", "export const m = global[key];", ["global"]],
	["Reflect.get", "export const m = Reflect.get(globalThis, key);", ["globalThis"]],
	["Object.values", "export const all = Object.values(self);", ["self"]],
	[
		"Object.getOwnPropertyDescriptor by a computed key",
		"export const d = Object.getOwnPropertyDescriptor(window, key);",
		["window"],
	],
	["a spread", "export const all = { ...globalThis };", ["globalThis"]],
	["an alias", "const g = globalThis;\nexport const m = g[key];", ["globalThis"]],
	["an argument", "inspect(globalThis);", ["globalThis"]],
	["the global object's eval", "globalThis.eval(text);", ["globalThis"]],
	[
		"the global object's Function by a string key",
		'new globalThis["Function"](text)();',
		["globalThis"],
	],
	[
		"the global object of the global object",
		"export const m = globalThis.globalThis[key];",
		["globalThis"],
	],
	["window.top", "export const m = window.top[key];", ["top"]],
];

// Reads of the global object by name, and names of it a file binds itself, each a module of its own.
const GLOBAL_READS = [
	"globalThis.fetch = fake;",
	'export const spy = vi.spyOn(globalThis, "fetch");',
	'export const temporal = Reflect.get(globalThis, "Temporal");',
	'Object.defineProperty(globalThis, "Temporal", descriptor);',
	"(globalThis as { gc?: () => void }).gc?.();",
	'export const has = typeof window !== "undefined" && "x" in globalThis;',
	"export const t = typeof window;",
	'export const g = globalThis["fetch"];',
	"if (window.self === window.top) {}",
	'window.top!.alert("x");',
	"declare global {\n\tinterface X {}\n}",
	"export const o = { window: 1, self: 2 };",
	"const window = { start: 1 };\nuse(window);",
	"function f(window: W): { readonly a: 1 } {\n\treturn g(window);\n}",
	"const { window } = claim;\nuse(window);",
	'import { self } from "./x.ts";\nuse(self);',
	"export const run = ([window, now]: Pair) => check(window, now);",
];

describe("import.meta", () => {
	const unread = (text: string): string[] =>
		scanModule(text)
			.unplaced.filter(({ why }) => why === "unread")
			.map(({ call }) => call);

	it("reads its members by name, a glob in the plain call on literal patterns, and its vitest through members by name", () => {
		const text = [
			"export const u = import.meta.url;",
			"export const d = import.meta.dirname;",
			"export const e = import.meta.env?.MODE;",
			"export const n = import.meta!.filename;",
			'export const r = import.meta.resolve("./x.ts");',
			'export const a = import.meta.glob("./a/*.ts", { eager: true });',
			'export const b = import.meta.glob<Record<string, unknown>>(["./b/*.ts", "!./b/c.ts"]);',
			'export const c = import.meta.vitest?.vi.importActual("./x.ts");',
		].join("\n");
		expect(unread(text)).toEqual([]);
		// An optional call reads as the plain one, its pattern a glob, which refs-modules refuses.
		expect(kinds('export const g = import.meta?.glob("./gen/*.ts");')).toEqual([
			["glob", "./gen/*.ts"],
		]);
	});

	it("reports the object as a value or by a computed key, a glob through a wrapper or on anything but literal patterns, and its vitest but through members by name", () => {
		const samples: readonly (readonly [string, string])[] = [
			["export const m = import.meta;", "meta"],
			['export const g = import.meta["glob"]("./gen/*.ts");', "meta"],
			['export const g = import.meta.glob!("./gen/*.ts");', "glob"],
			['export const g = import.meta!.glob("./gen/*.ts");', "glob"],
			['export const g = (import.meta.glob)("./gen/*.ts");', "glob"],
			['export const g = (import.meta.glob as any)("./gen/*.ts");', "glob"],
			['export const g = import.meta.glob(("./gen/*.ts"));', "glob"],
			['export const g = import.meta.glob(<string>"./gen/*.ts");', "glob"],
			['export const g = import.meta.glob([<string>"./gen/*.ts"]);', "glob"],
			['const enum P { X = "./gen/*.ts" }\nexport const g = import.meta.glob(P.X);', "glob"],
			['export const g = import.meta.globEager!("./gen/*.ts");', "globEager"],
			['export const v = import.meta.vitest["vi"].importActual("./gen/x.ts");', "vitest"],
			["export const v = Object.values(import.meta.vitest);", "vitest"],
			['const { ["vi"]: v } = import.meta.vitest;\nexport { v };', "vitest"],
			['export const v = import.meta.vitest.vitest["importActual"]("./gen/x.ts");', "vitest"],
			["if (import.meta.vitest) {}", "vitest"],
		];
		for (const [text, call] of samples) expect([text, unread(text)]).toEqual([text, [call]]);
	});
});

describe("the module runner's loaders and the global object", () => {
	it("reports the runner's loaders and Vitest's globals by name or string, and the global object read by a computed key, through reflection or handed on", () => {
		for (const [label, text, called] of RUNNER_USES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, called]);
		}
	});

	it("reads the global object by name, by a plain string key, through a cast and as a keyed call's first argument, and a name the file binds as its own", () => {
		for (const text of GLOBAL_READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});

	it("reports a use of the global object by its statement", () => {
		const text =
			"function connect(): void {\n\treturn;\n}\nconst state = globalThis as typeof globalThis & { [MARK]?: true };\n";
		expect(scanModule(text).unplaced).toEqual([
			{
				call: "globalThis",
				why: "unread",
				tokens: "const state = globalThis as typeof globalThis & { [ MARK ] ? : true }",
			},
		]);
	});
});

// node:vm by each form that loads it, its code-running names on any object, and the Function
// constructor's siblings reached through .constructor, with the names each reports.
const CODE_USES: readonly (readonly [string, string, readonly string[]])[] = [
	[
		"vm's runInThisContext",
		'import vm from "node:vm";\nvm.runInThisContext(text);',
		["vm", "runInThisContext"],
	],
	[
		"vm's Script",
		'import { Script } from "node:vm";\nnew Script(text).runInThisContext();',
		["vm", "runInThisContext"],
	],
	[
		"vm's compileFunction",
		'import { compileFunction } from "node:vm";\ncompileFunction(text)();',
		["vm"],
	],
	[
		"vm by getBuiltinModule",
		'process.getBuiltinModule("vm").runInThisContext(text);',
		["vm", "runInThisContext"],
	],
	["vm by require", 'const vm = require("node:vm");', ["vm"]],
	["vm by import()", 'const vm = await import("vm");', ["vm"]],
	["vm by a made require", 'const vm = createRequire(import.meta.url)("vm");', ["vm"]],
	["vm re-exported", 'export * from "node:vm";', ["vm"]],
	["vm's actual module through Vitest", 'const vm = await vi.importActual("node:vm");', ["vm"]],
	[
		"a code-running name on another object",
		"sandbox.runInContext(text, context);",
		["runInContext"],
	],
	[
		"a code-running name by a string key",
		'sandbox["compileFunction"](text)();',
		["compileFunction"],
	],
	[
		"a code-running name a pattern takes",
		"const { runInNewContext } = sandbox;",
		["runInNewContext"],
	],
	["a source text module", "new sandbox.SourceTextModule(text);", ["SourceTextModule"]],
	["createScript", "sandbox.createScript(text);", ["createScript"]],
	[
		"the async function constructor",
		"const AsyncFunction = (async () => {}).constructor;\nawait new AsyncFunction(text)();",
		["constructor"],
	],
	[
		"the generator function constructor",
		"const G = Object.getPrototypeOf(function* () {}).constructor;\nnew G(text)().next();",
		["constructor"],
	],
	[
		"a function's constructor called",
		"const F = (() => {}).constructor;\nF(text)();",
		["constructor"],
	],
	["a constructor constructed", "new fn.constructor(text);", ["constructor"]],
	[
		"a constructor's constructor",
		"fn.constructor.constructor(text)();",
		["constructor", "constructor"],
	],
	["a constructor by a string key", 'fn["constructor"](text);', ["constructor"]],
	["a constructor a pattern takes", "const { constructor } = fn;", ["constructor"]],
	["a constructor handed on", "use(parsed.constructor);", ["constructor"]],
];

// Uses of those names that run nothing.
const CODE_READS = [
	"export const n = error.constructor.name;",
	"export const m = error?.constructor?.name;",
	"if (x.constructor === Object) {}",
	"if (Object !== x.constructor) {}",
	"export const t = typeof x.constructor;",
	"class A {\n\tconstructor() {}\n}",
	"export const o = { constructor: 1, Script: 2, runInContext: 3 };",
	'import type { Script } from "node:vm";',
	"type S = { compileFunction: F; constructor: G };",
	"export type Script = () => void;",
	'import { type Script } from "./fake.ts";\nexport function createScript(): Script {\n\treturn run;\n}',
];

describe("node:vm and the Function constructor's siblings", () => {
	it("reports node:vm by each form that loads it, its code-running names on any object, and a .constructor read that is called, constructed or held", () => {
		for (const [label, text, called] of CODE_USES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, called]);
		}
	});

	it("reads a constructor's name, a comparison, a typeof, keys, types and a file's own names of the same words as uses that run nothing", () => {
		for (const text of CODE_READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});
});

const CP =
	'import { execFileSync, exec, execSync, fork, spawn, spawnSync } from "node:child_process";\n';
const PLACED_SCRIPT = 'fileURLToPath(new URL("./x.mjs", import.meta.url))';

// Node started as a child on code or on a script the reader can't place, a fork, and a shell that
// names node, with the call each reports.
const CHILD_USES: readonly (readonly [string, string, readonly string[]])[] = [
	["node -e", `${CP}execFileSync(process.execPath, ["-e", text]);`, ["execFileSync"]],
	["node --eval", `${CP}spawn(process.execPath, ["--eval", text]);`, ["spawn"]],
	["node -p", `${CP}spawnSync(process.execPath, ["-p", text]);`, ["spawnSync"]],
	["node on stdin", `${CP}spawn(process.execPath, ["-"], { input: text });`, ["spawn"]],
	["node --input-type", `${CP}spawn(process.execPath, ["--input-type=module"]);`, ["spawn"]],
	[
		"node on a computed script",
		`${CP}spawn(process.execPath, [path.join(dir, "x.mjs")]);`,
		["spawn"],
	],
	["node on argv it can't read", `${CP}spawn(process.execPath, args);`, ["spawn"]],
	["node by argv0", `${CP}spawnSync(process.argv0, ["-e", text]);`, ["spawnSync"]],
	["node by argv[0]", `${CP}spawnSync(process.argv[0], ["-e", text]);`, ["spawnSync"]],
	["node by name", `${CP}execFileSync("node", ["-e", text]);`, ["execFileSync"]],
	["node.exe by name", `${CP}execFileSync("NODE.EXE", ["-e", text]);`, ["execFileSync"]],
	[
		"node bound to a name",
		`${CP}const node = process.execPath;\nspawn(node, ["-e", text]);`,
		["spawn"],
	],
	[
		"a placed script with NODE_OPTIONS",
		`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], { env: { ...process.env, NODE_OPTIONS: "--require ./x.cjs" } });`,
		["spawn"],
	],
	[
		"a placed script with node_path in another case",
		`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], { env: { node_path: dir } });`,
		["spawn"],
	],
	[
		"a placed script with an environment it can't read",
		`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], { env: { ...env } });`,
		["spawn"],
	],
	[
		"a placed script with execArgv",
		`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], { execArgv: ["--require", x] });`,
		["spawn"],
	],
	[
		"a placed script with options it can't read",
		`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], options);`,
		["spawn"],
	],
	["a fork on a computed module", `${CP}fork(path.join(dir, "h.cjs"));`, ["fork"]],
	[
		"a fork with execArgv",
		`${CP}fork(fileURLToPath(new URL("./h.cjs", import.meta.url)), { execArgv: ["--require", x] });`,
		["fork"],
	],
	["a fork on node itself", `${CP}fork(process.execPath, ["-e", "0"]);`, ["fork"]],
	["a shell that names node", `${CP}exec("node -e 1");`, ["exec"]],
	["a shell it can't read", `${CP}execSync(command);`, ["execSync"]],
	[
		"a namespace's call",
		'import * as cp from "node:child_process";\ncp.spawnSync(process.execPath, ["-e", text]);',
		["spawnSync"],
	],
	[
		"a required module's call",
		'require("node:child_process").spawn(process.execPath, ["-e", text]);',
		["spawn"],
	],
	[
		"a pattern of a required module",
		'const { spawn: start } = require("child_process");\nstart(process.execPath, ["-e", text]);',
		["spawn"],
	],
];

// Children the reader reads: node on a placed script, with options that load nothing first, and
// programs but node.
const CHILD_READS = [
	`${CP}spawnSync(process.execPath, [${PLACED_SCRIPT}, "run"], { encoding: "utf8", timeout: 5_000 });`,
	`${CP}const script = ${PLACED_SCRIPT};\nspawnSync(process.execPath, [script]);`,
	`${CP}spawn(process.execPath, [new URL("./x.mjs", import.meta.url).pathname], { stdio: "inherit" });`,
	`${CP}fork(fileURLToPath(new URL("./w.cjs", import.meta.url)), ["a"], { stdio: "pipe" });`,
	`${CP}spawnSync("git", ["status"]);\nexecFileSync("ps", ["x"]);\nexec("git status");`,
	'db.exec("BEGIN");\nrun.spawn(process.execPath, ["-e", code]);',
	'spawn(process.execPath, ["-e", code]);',
	'import type { ChildProcess } from "node:child_process";\nexport type C = ChildProcess;',
];

describe("node started as a child", () => {
	it("reports a node child on code, on a script it can't place or with options that load first, a fork, and a shell that names node", () => {
		for (const [label, text, called] of CHILD_USES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, called]);
		}
	});

	it("reads a node child on a placed script with plain options, a fork on one, other programs, and calls of no child process", () => {
		for (const text of CHILD_READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});
});

const WT = 'import { Worker } from "node:worker_threads";\n';
const LISTED_WORKER = 'new URL("./w.mjs", import.meta.url)';

// A thread start whose options load code before its entry, with the call each reports.
// Each case's label, its text, and the calls other than the thread start that its text refuses.
const THREAD_OPTIONS: readonly (readonly [string, string, (readonly string[])?])[] = [
	["execArgv --require", `${WT}new Worker(${LISTED_WORKER}, { execArgv: ["--require", file] });`],
	["execArgv --import", `${WT}new Worker(${LISTED_WORKER}, { execArgv: ["--import", url] });`],
	[
		"execArgv --import=data:",
		`${WT}new Worker(${LISTED_WORKER}, { execArgv: ["--import=data:text/javascript,1"] });`,
	],
	[
		"env NODE_OPTIONS",
		`${WT}new Worker(${LISTED_WORKER}, { env: { ...process.env, NODE_OPTIONS: "--require x" } });`,
	],
	[
		"execArgv [] after NODE_OPTIONS is set",
		`${WT}process.env.NODE_OPTIONS = "--require x";\nnew Worker(${LISTED_WORKER}, { execArgv: [] });`,
		["NODE_OPTIONS"],
	],
	["execArgv [] alone", `${WT}new Worker(${LISTED_WORKER}, { execArgv: [] });`],
	["options it can't read", `${WT}new Worker(${LISTED_WORKER}, options);`],
	["a spread of options", `${WT}new Worker(${LISTED_WORKER}, { ...options });`],
];

describe("a thread start's options", () => {
	it("reports a thread start whose options set execArgv or env, or aren't an object literal of plain keys", () => {
		for (const [label, text, others = []] of THREAD_OPTIONS) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, ["worker", ...others]]);
		}
	});

	it("reads a thread start with no options or options that load nothing first", () => {
		for (const text of [
			`${WT}new Worker(${LISTED_WORKER});`,
			`${WT}new Worker(${LISTED_WORKER}, { name: "w", workerData: { a: 1 } });`,
		]) {
			expect([text, scanModule(text).unplaced]).toEqual([text, []]);
		}
	});
});

// Words the gate refuses as whole strings, built at run time so these sources hold none.
const word = (...parts: string[]): string => parts.join("");
const SHADOW_FLAG = word("--experimental-", "shadow-realm");

// Built-ins and process members outside the census's members, and the forms that hide which member
// a loading module gives, with the names each reports.
const BUILTIN_USES: readonly (readonly [string, string, readonly string[]])[] = [
	[
		"an inspector session",
		'import { Session } from "node:inspector";\nnew Session().connect();',
		["Session"],
	],
	[
		"an inspector session of the promises module",
		'import { Session } from "node:inspector/promises";',
		["Session"],
	],
	[
		"an inspector session by getBuiltinModule",
		'new (process.getBuiltinModule("inspector").Session)();',
		["Session"],
	],
	["node:repl", 'import { REPLServer } from "node:repl";', ["REPLServer"]],
	["process.binding", 'const { ContextifyScript } = process.binding("contextify");', ["binding"]],
	[
		"process.binding of the global object's process",
		'globalThis.process.binding("fs");',
		["binding"],
	],
	["process.dlopen", "process.dlopen({ exports: {} }, file);", ["dlopen"]],
	["a process member by a computed key", "export const m = process[key];", ["[computed]"]],
	["process handed on", "inspect(process);", ["process"]],
	[
		"getBuiltinModule of a name",
		"export const m = process.getBuiltinModule(name);",
		["[computed]"],
	],
	["getBuiltinModule held", "export const load = process.getBuiltinModule;", ["[computed]"]],
	[
		"Worker by a string key",
		'export const W = process.getBuiltinModule("worker_threads")["Worker"];',
		["Worker"],
	],
	[
		"Worker by a computed pattern key",
		'const { ["Worker"]: W } = await import("node:worker_threads");',
		["[computed]"],
	],
	[
		"Worker by a string key of a made require's module",
		'const wt = createRequire(import.meta.url)("node:worker_threads");\nnew wt["Worker"](url);',
		["Worker"],
	],
	[
		"a made require's cache",
		"const req = createRequire(import.meta.url);\nexport const m = req.cache[key];",
		["req"],
	],
	[
		"node:module's register through a made require",
		'const M = createRequire(import.meta.url)("node:module");\nM.register(url);',
		["register"],
	],
	[
		"node:module's register in place",
		'createRequire(import.meta.url)("node:module").register(url);',
		["register"],
	],
	[
		"node:module's Module",
		'const { Module } = createRequire(import.meta.url)("node:module");',
		["Module"],
	],
	[
		"node:module's register by getBuiltinModule",
		'process.getBuiltinModule("module").register(url);',
		["register"],
	],
	[
		"node:module constructed",
		'import Module from "node:module";\nnew Module(f).load(f);',
		["module"],
	],
	[
		"node:module's default",
		'export const Module = (await import("node:module")).default;',
		["Module", "default"],
	],
	["node:test's run", 'import { run } from "node:test";\nrun({ files });', ["run"]],
	[
		"node:test's run by getBuiltinModule",
		'process.getBuiltinModule("node:test").run({ files });',
		["run"],
	],
	[
		"node:sqlite's extensions",
		'import { DatabaseSync } from "node:sqlite";\nnew DatabaseSync(":memory:", { allowExtension: true }).loadExtension(file);',
		[word("allow", "Extension"), word("load", "Extension")],
	],
	["ShadowRealm by name", "new ShadowRealm().evaluate(text);", [word("Shadow", "Realm")]],
	[
		"the ShadowRealm flag",
		`export default { test: { execArgv: ["${SHADOW_FLAG}"] } };`,
		[SHADOW_FLAG],
	],
	[
		"child_process handed on",
		'import cp from "node:child_process";\nhandle(cp);',
		["cp", "child_process"],
	],
	[
		"child_process re-exported",
		'export * from "node:child_process";',
		["node:child_process", "child_process"],
	],
	[
		"child_process's private fork",
		'import { _forkChild } from "node:child_process";',
		["_forkChild"],
	],
	[
		"v8's flags",
		'import v8 from "node:v8";\nv8.setFlagsFromString("--allow-natives-syntax");',
		["setFlagsFromString"],
	],
	["a module no file uses", 'import cluster from "node:cluster";\ncluster.fork();', ["fork"]],
];

// Uses the census holds, each a module of its own.
const BUILTIN_READS = [
	'import { readFileSync } from "node:fs";\nreadFileSync(file);',
	'import fs from "node:fs";\nfs.readFileSync(file);\nhandle(fs);',
	'import path from "node:path";\nexport const p = path.join(a, b);',
	"export const env = process.env.CI;\nprocess.exit(process.argv.length);",
	'export const fs = process.getBuiltinModule("node:fs").readFileSync(file);',
	'import { open, url } from "node:inspector";\nopen();\nurl();',
	'import { Worker } from "node:worker_threads";',
	'import * as childProcess from "node:child_process";\nvi.spyOn(childProcess, "spawn");',
	'Object.defineProperty(process, "platform", { value: "linux" });',
	'import EventEmitter from "node:events";\nexport const e = new EventEmitter();',
	'import assert from "node:assert/strict";\nassert(value);',
	'export type T = typeof import("node:child_process");',
	"export function f(process: P): string {\n\treturn process.request;\n}",
	'import type { Worker } from "node:worker_threads";\nexport type W = Worker;',
];

describe("Node's built-ins", () => {
	it("reports a built-in's or process's member outside the census, a loading module handed on or read by a key, and ShadowRealm and node:sqlite's extensions", () => {
		for (const [label, text, called] of BUILTIN_USES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([label, unread.map(({ call }) => call)]).toEqual([label, called]);
		}
	});

	it("reads a built-in's members the census holds, a data module handed on, a keyed call's key, a type query and a file's own process", () => {
		for (const text of BUILTIN_READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});

	it("reports a prototype written through the global object's string key, a keyed call, an owner the file doesn't declare or a global constructor's computed member", () => {
		const SET = '.execArgv = ["--import=x"];';
		const CASES: readonly (readonly [string, readonly string[]])[] = [
			[`globalThis["Object"].prototype${SET}`, ["prototype"]],
			[`globalThis[\`Object\`].prototype${SET}`, ["prototype"]],
			[`global["Object"].prototype${SET}`, ["prototype"]],
			[`const O = globalThis["Object"];\nconst { prototype } = O;\nprototype${SET}`, ["prototype"]],
			[`const O = Date.now() > 0 ? Object : Array;\nO.prototype${SET}`, ["prototype"]],
			[`const O = undefined ?? Object;\nO.prototype${SET}`, ["prototype"]],
			[`const O = [Object][0];\nO.prototype${SET}`, ["prototype"]],
			[`const O = { C: Object }.C;\nO.prototype${SET}`, ["prototype"]],
			[`export function set(C) {\n\tC.prototype${SET}\n}`, ["prototype"]],
			["Object.assign((flag ? Object : Array).prototype, { execArgv: [] });", ["prototype"]],
			[`Reflect.get(Object, "prototype")${SET}`, ["prototype"]],
			[
				`Object.getOwnPropertyDescriptor(Object, "prototype").value${SET}`,
				["Object.getOwnPropertyDescriptor"],
			],
			[`Reflect.get(Object, key)${SET}`, ["Reflect.get"]],
			[
				`const d = Object.getOwnPropertyDescriptors(Object);\nd["proto" + "type"].value${SET}`,
				["Object.getOwnPropertyDescriptors", "prototype"],
			],
			[`const k = "proto" + "type";\nObject[k]${SET}`, ["[computed]"]],
			[
				`import { Store } from "./s.ts";\nexport function f(Store) {\n\tStore.prototype${SET}\n}`,
				["prototype"],
			],
			[`import { Store } from "./s.ts";\nlet Other = Store;\nOther.prototype${SET}`, ["prototype"]],
			[`const { Verifier } = await load();\nVerifier.prototype${SET}`, ["prototype"]],
			[
				`const [{ Registry }] = await Promise.all([import("./r.ts"), other()]);\nRegistry.prototype${SET}`,
				["prototype"],
			],
			[`export function f(provider) {\n\tprovider.Client.prototype${SET}\n}`, ["prototype"]],
			[
				'import net from "node:net";\nObject.assign(net.Socket.prototype, { connect });',
				["prototype"],
			],
		];
		for (const [text, called] of CASES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([text, unread.map(({ call }) => call)]).toEqual([text, called]);
		}
		const READS = [
			"class Box {}\nBox.prototype.size = 1;",
			"export function Make() {}\nMake.prototype.size = 1;",
			'export const has = Object.prototype.hasOwnProperty.call({ a: 1 }, "a");',
			"export const xs = [1, 0].filter(Boolean);",
			'export const keys = Object.getOwnPropertyNames(Error.prototype).includes("name");',
			"export const one = Math.max(1, 2);",
			'import { Server } from "./s.ts";\nexport const s: Server | null = null;\nvi.spyOn(Server.prototype, "listen");',
			'const { Verifier } = await import("./v.ts");\nVerifier.prototype.prepare = () => 1;',
			'const [, { Registry }] = await Promise.all([import("./a.ts"), import("./r.ts")]);\nvi.spyOn(Registry.prototype, "state");',
			'it("x", async () => {\n\tconst { Verifier } = await import("./v.ts");\n\tvi.spyOn(Verifier.prototype, "prepare");\n});',
			'if (on) {\n\tconst { Verifier } = await import("./v.ts");\n\tVerifier.prototype.prepare = () => 1;\n}',
		];
		for (const text of READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});

	it("reports a built-in constructor's member by a computed key past a cast or parentheses, through an alias or the global object, and a pattern's computed or prototype key of a value that isn't the file's own class", () => {
		const SET = '.execArgv = ["--import=x"];';
		const K = 'const k = "proto" + "type";\n';
		const CASES: readonly (readonly [string, readonly string[]])[] = [
			[`${K}(Object as any)[k]${SET}`, ["[computed]"]],
			[`${K}((Object))[k]${SET}`, ["[computed]"]],
			[`${K}Object![k]${SET}`, ["[computed]"]],
			[`${K}const p = Object?.[k];\np${SET}`, ["prototype"]],
			[`${K}const O = Object;\nO[k]${SET}`, ["[computed]"]],
			[`${K}globalThis.Object[k]${SET}`, ["[computed]"]],
			[`${K}(globalThis as any)["Object"][k]${SET}`, ["[computed]"]],
			[`${K}(globalThis as any).Object[k]${SET}`, ["[computed]"]],
			[`${K}const { [k]: p } = Object;\np${SET}`, ["prototype"]],
			[
				`const O = flag ? Object : Array;\nconst { prototype } = O;\nprototype${SET}`,
				["prototype"],
			],
		];
		for (const [text, called] of CASES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([text, unread.map(({ call }) => call)]).toEqual([text, called]);
		}
		const READS = [
			'const m: Record<string, number> = { a: 1 };\nconst k = "a";\nexport const v = m?.[k];',
			'const k = "a";\nconst { [k]: v } = { a: 1 } as Record<string, number>;\nexport const w = v;',
			"export type T = { [key: string]: Error };",
			"class Box {}\nconst { prototype } = Box;\nprototype.size = 1;",
			"export const at = [Object.keys({ a: 1 })][0];\nexport const n = (Object.keys({}) as string[])[0];",
		];
		for (const text of READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});

	it("reads the global object's process by a plain or template key, Reflect.get's value and a conditional's first branch as process, and refuses a call that sets or replaces it", () => {
		const CASES: readonly (readonly [string, readonly string[]])[] = [
			['globalThis["process"].env.NODE_OPTIONS = "--require x";', ["NODE_OPTIONS"]],
			["globalThis[`process`].env.NODE_OPTIONS = x;", ["NODE_OPTIONS"]],
			['global["process"].execArgv.push("--import=x");', ["execArgv"]],
			['globalThis["process"].execPath = "/bin/sh";', ["execPath"]],
			['globalThis["process"].argv[0] = "/bin/sh";', ["argv"]],
			['Reflect.get(globalThis, "process").env.NODE_OPTIONS = "--require x";', ["NODE_OPTIONS"]],
			["export const p = flag ? process : null;", ["process"]],
			["export const p = flag ? (other, process) : null;", ["process"]],
			['Object.defineProperty(globalThis, "process", { value: fake });', ["process"]],
			['Reflect.set(globalThis, "process", fake);', ["process"]],
			['import { vi } from "vitest";\nvi.stubGlobal("process", fake);', ["process", "stubGlobal"]],
		];
		for (const [text, called] of CASES) {
			const unread = scanModule(text).unplaced.filter(({ why }) => why === "unread");
			expect([text, unread.map(({ call }) => call)]).toEqual([text, called]);
		}
		const READS = [
			'export const platform = globalThis["process"].platform;',
			'export const has = Reflect.has(globalThis, "process");',
			'export const fetcher = globalThis["fetch"];',
			"export const o = { process: 1, a: flag ? 1 : 2 };",
			"export interface I {\n\ta?: string\n\tprocess: number\n}",
		];
		for (const text of READS) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});
});

describe("Vitest's module calls", () => {
	it("reads vi.mock, vi.importActual and the other mock calls' paths as loading calls", () => {
		const text = [
			'vi.mock("./a.ts", () => ({}));',
			'vi.doMock("./b.ts");',
			'vi.unmock("./c.ts");',
			'vi.doUnmock("./d.ts");',
			'const e = await vi.importActual("./e.ts");',
			'const f = await vi.importMock<typeof import("./f-type.ts")>("./f.ts");',
			'vi.mock(import("./g.ts"), () => ({}));',
			'vi.mock("./h.ts", { spy: true });',
			'other.mock("./i.ts");',
			'vi.fn("./j.ts");',
		].join("\n");
		expect(kinds(text)).toEqual([
			["mock", "./a.ts"],
			["mock", "./b.ts"],
			["mock", "./c.ts"],
			["mock", "./d.ts"],
			["mock", "./e.ts"],
			["dynamic", "./f-type.ts"],
			["mock", "./f.ts"],
			["dynamic", "./g.ts"],
			["mock", "./h.ts"],
			["other", "./i.ts"],
			["other", "./j.ts"],
		]);
		expect(scanModule(text).unplaced.map(({ why, tokens }) => [why, tokens])).toEqual([
			["mocked", 'vi . doMock ( "./b.ts" )'],
			["mocked", 'vi . importMock < typeof import ( "./f-type.ts" ) > ( "./f.ts" )'],
		]);
		expect(scanModule("vi.mock(name, () => ({}));").unplaced).toEqual([
			{ call: "mock", why: "computed", tokens: "vi . mock ( name , ( ) = > ( { } ) )" },
		]);
	});

	it("reports a mock call that may load a __mocks__ file in place of its module: no factory, options but { spy: true }, and importMock", () => {
		const mocked = [
			'vi.mock("zod");',
			'vi.doMock("./h.mjs");',
			'vi.mock("zod", {});',
			'vi.mock("zod", { spy: false });',
			'vi.mock("zod", { spy: true, factory });',
			'vi.mock("zod", factory);',
			'vi.mock(import("./u.ts"));',
			'await vi.importMock("zod");',
			'await vitest.importMock("./u.ts");',
		];
		for (const text of mocked) {
			const whys = scanModule(text).unplaced.map(({ why }) => why);
			expect([text, whys]).toEqual([text, ["mocked"]]);
		}
		const kept = [
			'vi.mock("zod", () => ({}));',
			'vi.mock("./u.ts", async (importOriginal) => ({ ...(await importOriginal()) }));',
			'vi.mock("./u.ts", async () => {\n\treturn {};\n});',
			'vi.doMock("./u.ts", function () {\n\treturn {};\n});',
			'vi.mock("./u.ts", (original): object => ({}));',
			'vi.mock("./u.ts", original => ({}));',
			'vi.mock(import("./u.ts"), () => ({}));',
			'vi.mock("node:child_process", { spy: true });',
			'vi.mock("node:child_process", { spy: true, });',
			'vi.unmock("zod");\nvi.doUnmock("zod");\nawait vi.importActual("zod");',
		];
		for (const text of kept) expect([text, scanModule(text).unplaced]).toEqual([text, []]);
	});
});

describe("JSDoc imports and declare module", () => {
	it("reads declare module's name, and a wildcard one as a pattern", () => {
		const text = [
			'declare module "./gen/aug.js" {',
			"\tinterface X { y: number }",
			"}",
			'declare module "*.svg" {',
			"\tconst url: string;",
			"\texport default url;",
			"}",
			'module "pkg" {',
			"\texport const x: number;",
			"}",
			'export declare module "./gen/more.js" {}',
			"export {};",
		].join("\n");
		expect(kinds(text)).toEqual([
			["declare", "./gen/aug.js"],
			["declare", "*.svg"],
			["declare", "pkg"],
			["declare", "./gen/more.js"],
		]);
		// module as a name or a member declares nothing.
		expect(kinds('const m = module;\nm.module("./x");\nmodule.exports = "./y";')).toEqual([
			["other", "./x"],
			["other", "./y"],
		]);
	});

	it("reads import types and @import tags in /** */ comments, and nothing in other comments", () => {
		expect(kinds(JSDOC.join("\n"))).toEqual(JSDOC_KINDS);
	});

	it("reads a JSDoc block with CRLF line ends", () => {
		expect(kinds(JSDOC.join("\r\n"))).toEqual(JSDOC_KINDS);
	});
});

describe("literals", () => {
	const everyKind = [
		'import a from "./static.ts";',
		'import "./bare.ts";',
		'export * from "./star.ts";',
		'export { b } from "./named.ts";',
		'const c = await import("./dynamic.ts");',
		'const d = require("./require.cjs");',
		'const e = require.resolve("./resolve.cjs");',
		'const f = import.meta.resolve("./meta-resolve.ts");',
		'const g = new URL("./url.json", import.meta.url);',
		'const h = createRequire(import.meta.url)("./made.cjs");',
		'/// <reference path="./reference.d.ts" />',
		'const i = "./other.ts";',
		'import type { T } from "./type.ts";',
	].join("\n");

	it("names the kind of code that uses each literal", () => {
		expect(kinds(everyKind)).toEqual([
			["static", "./static.ts"],
			["bare", "./bare.ts"],
			["static", "./star.ts"],
			["static", "./named.ts"],
			["dynamic", "./dynamic.ts"],
			["require", "./require.cjs"],
			["resolve", "./resolve.cjs"],
			["resolve", "./meta-resolve.ts"],
			["url", "./url.json"],
			["create-require", "./made.cjs"],
			["reference-path", "./reference.d.ts"],
			["other", "./other.ts"],
			["type", "./type.ts"],
		]);
	});

	it("reads type-only imports and exports as type across lines, and import { type x } as runtime", () => {
		const text = [
			"import type {",
			"\tA,",
			"\tB,",
			'} from "./types-a.ts";',
			"export type {",
			"\tC,",
			'} from "./types-c.ts";',
			'import type * as D from "./types-d.ts";',
			'import type E from "./types-e.ts";',
			'export type * from "./types-f.ts";',
			'import type G = require("./types-g.cjs");',
			"import {",
			"\ttype H,",
			"\ttype I,",
			'} from "./runtime-h.ts";',
			'export { type J } from "./runtime-j.ts";',
			'import type, { K } from "./runtime-k.ts";',
			'import type from "./runtime-default.ts";',
			'import L = require("./runtime-l.cjs");',
		].join("\n");
		expect(kinds(text)).toEqual([
			["type", "./types-a.ts"],
			["type", "./types-c.ts"],
			["type", "./types-d.ts"],
			["type", "./types-e.ts"],
			["type", "./types-f.ts"],
			["type", "./types-g.cjs"],
			["static", "./runtime-h.ts"],
			["static", "./runtime-j.ts"],
			["static", "./runtime-k.ts"],
			["static", "./runtime-default.ts"],
			["require", "./runtime-l.cjs"],
		]);
	});

	it("reads a statement's own specifier only, not the strings after it", () => {
		const text = [
			'import data from "./data.json" with { type: "json" };',
			'export const name = "./after-export.ts";',
			'export default { load: () => import("./in-export.ts") };',
		].join("\n");
		expect(kinds(text)).toEqual([
			["static", "./data.json"],
			["other", "json"],
			["other", "./after-export.ts"],
			["dynamic", "./in-export.ts"],
		]);
	});

	it("reads triple-slash references, and nothing from other comments", () => {
		const text = [
			'/// <reference path="./globals.d.ts" />',
			"/// <reference types='node' />",
			'/// <reference lib="es2025" />',
			'// <reference path="./two-slashes.d.ts" />',
			'/* /// <reference path="./in-block.d.ts" /> */',
			'import a from "./a.ts";',
		].join("\n");
		expect(kinds(text)).toEqual([
			["reference-path", "./globals.d.ts"],
			["reference-types", "node"],
			["static", "./a.ts"],
		]);
	});

	it("reads a triple-slash path in any spelling as its own kind, and reports a directive tsc reads in a form it doesn't", () => {
		const text = [
			'/// <reference path="gen/x.d.ts" />',
			"/// <Reference Path='..\\up.d.ts' />",
			'/// <reference types="vite/client" resolution-mode="import" />',
			'/// <reference lib="dom" preserve="true" />',
			'/// <reference no-default-lib="true" />',
			"/// <reference foo='x' />",
			"/// <reference path=unquoted.d.ts />",
			"/// <amd-dependency path='./amd' />",
			"/// <amd-module name='m' />",
			"/// <summary>not a directive</summary>",
		].join("\n");
		const scan = scanModule(text);
		expect(scan.literals.map(({ kind, value }) => [kind, value])).toEqual([
			["reference-path", "gen/x.d.ts"],
			["reference-path", "..\\up.d.ts"],
			["reference-types", "vite/client"],
		]);
		expect(scan.unplaced).toEqual([
			{ call: "reference", why: "directive", tokens: "/// <reference foo='x' />" },
			{ call: "reference", why: "directive", tokens: "/// <reference path=unquoted.d.ts />" },
			{ call: "amd-dependency", why: "directive", tokens: "/// <amd-dependency path='./amd' />" },
			{ call: "amd-module", why: "directive", tokens: "/// <amd-module name='m' />" },
		]);
	});

	it("skips samples in comments, regular expressions and templates, and reads the code around them", () => {
		const text = [
			'// import x from "./line-comment.ts";',
			'/* const y = require("./block-comment.cjs"); */',
			'const pattern = /import\\("\\.\\/in-regex"\\)/;',
			'const quote = /["\']/g; const after = await import("./after-regex.ts");',
			'const ratio = total / count; const later = require("./after-division.cjs"); const rest = a / b;',
			'const half = 10 / 2; const next = require("./after-number.cjs"); const part = (a) / 4;',
			'const sample = `import z from "./in-template.ts";`;',
			'const built = `${await import("./in-substitution.ts")}`;',
			'const nested = `a${`b${require("./nested.cjs")}`}`;',
			'const close = `${{ a: 1 }.a}${/["}]/.test(s)}`; import("./after-template.ts");',
		].join("\n");
		expect(kinds(text)).toEqual([
			["dynamic", "./after-regex.ts"],
			["require", "./after-division.cjs"],
			["require", "./after-number.cjs"],
			["other", 'import z from "./in-template.ts";'],
			["other", "${}"],
			["dynamic", "./in-substitution.ts"],
			["other", "a${}"],
			["other", "b${}"],
			["require", "./nested.cjs"],
			["other", "${}${}"],
			["dynamic", "./after-template.ts"],
		]);
	});

	it("reads a module after a hashbang line and through optional chaining", () => {
		const text = [
			"#!/usr/bin/env node",
			'import a from "./a.ts";',
			'const b = require?.resolve?.("./b.cjs");',
		].join("\n");
		expect(kinds(text)).toEqual([
			["static", "./a.ts"],
			["resolve", "./b.cjs"],
		]);
	});

	it("follows createRequire and require through the names they are bound to", () => {
		const text = [
			'import { createRequire as makeRequire } from "node:module";',
			"const load = createRequire(import.meta.url);",
			'load("pkg-made");',
			'load.resolve("pkg-made-resolve");',
			"const local: NodeJS.Require = makeRequire(import.meta.url);",
			'local("pkg-renamed");',
			"const plain = require;",
			'plain("pkg-plain");',
			'createRequire(import.meta.url).resolve("pkg-direct");',
			'createRequire("/abs/base/");',
			'unrelated("pkg-unrelated");',
			"const compared = other === createRequire(import.meta.url);",
			'compared("pkg-compared");',
		].join("\n");
		expect(kinds(text)).toEqual([
			["static", "node:module"],
			["create-require", "pkg-made"],
			["resolve", "pkg-made-resolve"],
			["create-require", "pkg-renamed"],
			["require", "pkg-plain"],
			["resolve", "pkg-direct"],
			["create-require", "/abs/base/"],
			["other", "pkg-unrelated"],
			["other", "pkg-compared"],
		]);
	});

	it("reads new URL as module-relative only against import.meta.url", () => {
		const text = [
			'new URL("data/a.json", import.meta.url);',
			"new URL(`./b-${name}.json`, import.meta.url,);",
			'new URL("/c", location.href);',
			'new URL("https://example.com/d");',
			'URL("./e.json", import.meta.url);',
		].join("\n");
		expect(kinds(text)).toEqual([
			["url", "data/a.json"],
			["url", "./b-${}.json"],
			["other", "/c"],
			["other", "https://example.com/d"],
			["other", "./e.json"],
		]);
	});

	it("reads import.meta.glob's patterns as glob, alone, in an array and after type arguments", () => {
		const text = [
			'const a = import.meta.glob("./a/*.ts");',
			'const b = import.meta.glob(["./b/*.ts", "!./b/skip.ts"], { eager: true, query: "?raw" });',
			'const c = import.meta.glob<Record<string, X>>("../c/**/*.ts");',
			'const d = other.glob("./d/*.ts");',
			'const e = import.meta.globals("./e.ts");',
			'const f = list(["./f.ts"]);',
		].join("\n");
		expect(kinds(text)).toEqual([
			["glob", "./a/*.ts"],
			["glob", "./b/*.ts"],
			["glob", "!./b/skip.ts"],
			["other", "?raw"],
			["glob", "../c/**/*.ts"],
			["other", "./d/*.ts"],
			["other", "./e.ts"],
			["other", "./f.ts"],
		]);
	});

	it("cooks escapes, so an escaped specifier or name reads as what it loads", () => {
		const text = [
			`import("${bs}u002e/escaped-u.ts");`,
			`require("${bs}x2e${bs}x2e/escaped-x.cjs");`,
			`import("${bs}u{2e}/escaped-braced.ts");`,
			`requir${bs}u0065("./escaped-name.cjs");`,
			`import("./line-${bs}\ncontinued.ts");`,
			`const quoted = "a${bs}"b";`,
		].join("\n");
		expect(kinds(text)).toEqual([
			["dynamic", "./escaped-u.ts"],
			["require", "../escaped-x.cjs"],
			["dynamic", "./escaped-braced.ts"],
			["require", "./escaped-name.cjs"],
			["dynamic", "./line-continued.ts"],
			["other", 'a"b'],
		]);
	});

	it("cooks a legacy octal escape and a code point escape of any length as JavaScript does, in strings and names", () => {
		expect(kinds(LONG_ESCAPES)).toEqual([
			["require", "./gen/x.cjs"],
			["require", "./gen/x.cjs"],
			["require", "./gen/y.cjs"],
		]);
		const octal = [`"${bs}08"`, `"${bs}400"`, `"${bs}8${bs}9"`, `"${bs}1234"`, `"${bs}0"`].join(
			";\n",
		);
		expect(kinds(octal).map(([, value]) => value)).toEqual(["\u00008", " 0", "89", "S4", "\u0000"]);
	});

	it("reads an import() in a type position as a runtime import", () => {
		const text = 'type T = typeof import("./typed.ts");\nlet u: import("./annotated.ts").U;';
		expect(kinds(text)).toEqual([
			["dynamic", "./typed.ts"],
			["dynamic", "./annotated.ts"],
		]);
	});

	it("ends an unterminated string at its line, and reads the next line", () => {
		expect(kinds('const broken = "./open.ts\nimport("./next.ts");')).toEqual([
			["other", "./open.ts"],
			["dynamic", "./next.ts"],
		]);
	});
});

describe("runner configs", () => {
	it("reads the keys a config sets and its module keys' values, and reports a value it can't place", () => {
		const text = [
			'const SETUP = "./setup.ts";',
			"const name = process.env.NAME;",
			"const config = { resolve: {} };",
			'config.resolve["x"] = 1;',
			"config.root = here;",
			"export default {",
			"\talias,",
			'\t"mainFields": [],',
			'\t["jsxInject"]: "",',
			"\tget extensions() { return []; },",
			"\ttest: {",
			'\t\tsetupFiles: ["./a.ts", flag ? SETUP : "./b.ts", ("./c.ts") as string],',
			"\t\tglobalSetup: name,",
			'\t\tinclude: ["test/**/*.spec.ts", `x/${name}/*.ts`],',
			'\t\tincludeSource: ["./src/" + name],',
			'\t\texecArgv: ["--import", fileURLToPath(new URL("./u.ts", import.meta.url))],',
			"\t\tisolate: false,",
			"\t\tentry: [true, 1, null, undefined],",
			"\t},",
			"};",
		].join("\n");
		const settings = runnerSettings(text);
		expect(settings.keys).toEqual([
			"resolve",
			"x",
			"root",
			"alias",
			"mainFields",
			"jsxInject",
			"extensions",
			"test",
			"setupFiles",
			"globalSetup",
			"include",
			"includeSource",
			"execArgv",
			"isolate",
			"entry",
		]);
		expect(settings.values.map(({ key, value }) => `${key}=${value}`)).toEqual([
			"setupFiles=./a.ts",
			"setupFiles=./setup.ts",
			"setupFiles=./b.ts",
			"setupFiles=./c.ts",
			"include=test/**/*.spec.ts",
			"include=x/${}/*.ts",
			"execArgv=--import",
		]);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"setupFiles computed",
			"globalSetup computed",
			"include template",
			"includeSource mixed",
			"execArgv unread",
		]);
		expect(settings.open).toBe(false);
	});

	it("reports a computed key, a computed method name and a member set through brackets that it can't read, and reads a plain one", () => {
		const text = [
			'const k = "alias";',
			"export default {",
			"\tresolve: { [k]: { x: './lib' } },",
			"\tother: { [`alias`]: {} },",
			"\tmore: { [`al${'ias'}`]: {} },",
			"\t[k]() { return 1; },",
			"\tget [k]() { return 1; },",
			"};",
			'config.resolve["alias"] = {};',
			"config.resolve[k] = {};",
			"config.resolve.alias ||= {};",
			"const [a, b] = list;",
			"if (x) [a, b] = [b, a];",
			"const names: string[] = [];",
			"type Index = { [key: string]: string };",
			"type Mapped = { [K in Keys]: string };",
		].join("\n");
		const settings = runnerSettings(text);
		expect(settings.keys).toEqual(["resolve", "x", "other", "alias", "more", "alias", "alias"]);
		expect(settings.unplaced.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`)).toEqual([
			"key unread [ k ]",
			"key unread [ `al${'ias'}` ]",
			"key unread [ k ]",
			"key unread get [ k ]",
			"key unread [ k ]",
			// A redirecting name as a string anywhere but a key.
			'alias unread const k = "alias"',
		]);
	});

	it("reports Proxy in a runner config by its own reason, by name or by a string but not in a type", () => {
		const text = [
			"const a: Proxy = new Proxy({}, handler);",
			'const b = globalThis["Proxy"];',
			"interface Shape { Proxy: string }",
		].join("\n");
		const settings = runnerSettings(text);
		expect(settings.unplaced.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`)).toEqual([
			"Proxy proxy const a : Proxy = new Proxy ( { } , handler )",
			'Proxy proxy [ "Proxy" ]',
		]);
	});

	it("reports a runner config's env whatever it holds, and an envPrefix that could take NODE_ in", () => {
		const unread = (text: string): string[] =>
			runnerSettings(text).unplaced.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`);
		expect(
			unread(
				'export default { envPrefix: ["VITE_", "APP_"], test: { env: { FOO: "bar", "A-B": "1", C: 2, D: true } } };\n',
			),
		).toEqual([
			'envPrefix unread envPrefix : [ "VITE_" , "APP_" ]',
			'env unread env : { FOO : "bar" , "A-B" : "1" , C : 2 , D : true }',
		]);
		expect(
			unread(
				[
					'export default { test: { env: { NODE_OPTIONS: "--require ./gen/x.cjs" } } };',
					'export const a = { env: { node_path: "./gen" } };',
					"export const b = { env: { FOO: name, BAR: `x${y}` } };",
					"export const c = { env };",
					'export const d = { env: { ...process.env, FOO: "1" } };',
					'export const e = { envPrefix: ["VITE_", "NODE_"] };',
					'export const f = { envPrefix: "N" };',
					'export const g = { envPrefix: "node_x" };',
					'export const h = { envPrefix: "" };',
					"export const i = { envPrefix: prefix };",
					'config.test.env = { NODE_OPTIONS: "--import ./gen/x.mjs" };',
				].join("\n"),
			),
		).toEqual([
			'env unread env : { NODE_OPTIONS : "--require ./gen/x.cjs" }',
			'NODE_OPTIONS unread NODE_OPTIONS : "--require ./gen/x.cjs"',
			'env unread env : { node_path : "./gen" }',
			'node_path unread node_path : "./gen"',
			"env unread env : { FOO : name , BAR : `x${y}` }",
			"env unread { env }",
			'env unread env : { . . . process . env , FOO : "1" }',
			'envPrefix unread envPrefix : [ "VITE_" , "NODE_" ]',
			'envPrefix unread envPrefix : "N"',
			'envPrefix unread envPrefix : "node_x"',
			'envPrefix unread envPrefix : ""',
			"envPrefix unread envPrefix : prefix",
			'env unread env = { NODE_OPTIONS : "--import ./gen/x.mjs" }',
			'NODE_OPTIONS unread NODE_OPTIONS : "--import ./gen/x.mjs"',
		]);
		// Below a config object, by name, by a string key, through Object.assign, bound to a name or
		// to a pattern's name with a default; and a key named for one of Node's own variables.
		expect(
			unread(
				[
					"const config = factory();",
					'config.test.env.LD_PRELOAD = "./gen/x.so";',
					'config.test.env["DYLD_INSERT_LIBRARIES"] = "./gen/x.dylib";',
					'Object.assign(config.test.env, { PATH: "./gen/bin" });',
					"const e = config.test.env;",
					"const { env = {} } = config.test;",
					'export const extra = { NODE_OPTIONS: "--require ./gen/x.cjs" };',
					"export const kept = { retry: process.env.CI ? 1 : 0, mode: import.meta.env.MODE };",
					"export default config;",
				].join("\n"),
			),
		).toEqual([
			'NODE_OPTIONS unread NODE_OPTIONS : "--require ./gen/x.cjs"',
			"mode unread mode : import . meta . env . MODE",
			'env unread config . test . env . LD_PRELOAD = "./gen/x.so"',
			'env unread config . test . env [ "DYLD_INSERT_LIBRARIES" ] = "./gen/x.dylib"',
			'assign unread Object . assign ( config . test . env , { PATH : "./gen/bin" } )',
			'env unread Object . assign ( config . test . env , { PATH : "./gen/bin" } )',
			"env unread const e = config . test . env",
			"env unread { env = { } }",
		]);
	});

	it("reports a mode, test.mode or an inline project's, but a literal that names no path, and an envPrefix but VITE_ alone or as an array's one item", () => {
		const unread = (text: string): string[] =>
			runnerSettings(text)
				.unplaced.filter(({ call }) => call === "mode" || call === "envPrefix")
				.map(({ call, why, tokens }) => `${call} ${why} ${tokens}`);
		expect(
			unread(
				[
					'export const a = { mode: "test", test: { mode: "heavy" }, envPrefix: "VITE_" };',
					'export const b = { envPrefix: ["VITE_"], test: { projects: [{ mode: "live" }] } };',
					'writeFileSync("x", "", { mode: 0o600 });',
					"export const l = { mode: undefined, test: { mode: 1 } };",
					'export const c = { mode: "x/vars" };',
					'export const d = { test: { mode: "x/../../../e2e/vars" } };',
					'export const e = { test: { projects: [{ mode: "x\\\\vars", test: { name: "p" } }] } };',
					'export const f = { mode: "a..b" };',
					'export const g = { mode: "x" + "/vars" };',
					"export const h = { mode: tier, test: { mode } };",
					'export const i = { envPrefix: ["VITE_", "VITE_"] };',
					'export const j = { envPrefix: ["APP_"] };',
					'export const k = { envPrefix: "vite_" };',
					"delete config.mode;",
				].join("\n"),
			),
		).toEqual([
			'mode unread mode : "x/vars"',
			'mode unread mode : "x/../../../e2e/vars"',
			'mode unread mode : "x\\\\vars"',
			'mode unread mode : "a..b"',
			'mode unread mode : "x" + "/vars"',
			"mode unread mode : tier",
			"mode unread { mode }",
			'envPrefix unread envPrefix : [ "VITE_" , "VITE_" ]',
			'envPrefix unread envPrefix : [ "APP_" ]',
			'envPrefix unread envPrefix : "vite_"',
			"mode unread mode",
		]);
	});

	it("reads the keys Vitest loads modules by as module keys, set as keys or through members, and reports a cache folder", () => {
		const settings = runnerSettings(
			[
				"export default {",
				"  test: {",
				'    environment: "./gen/env.ts",',
				'    runner: "gen/runner",',
				'    snapshotSerializers: ["./gen/ser.ts"],',
				'    snapshotEnvironment: "./gen/snapenv.ts",',
				'    diff: "./gen/diff.ts",',
				'    coverage: { provider: "custom", customProviderModule: "./gen/cov.ts" },',
				'    experimental: { vcsProvider: "./gen/vcs.ts", openTelemetry: { sdkPath: "./gen/otel.mjs" } },',
				'    reporters: ["default", "./gen/rep.ts"],',
				'    fsModuleCachePath: "gen/cache",',
				"  },",
				"};",
				'config.test.setupFiles = ["./gen/setup.ts"];',
				'config.test["globalSetup"] = name;',
			].join("\n"),
		);
		expect(settings.values.map(({ key, value }) => `${key}=${value}`)).toEqual([
			"environment=./gen/env.ts",
			"runner=gen/runner",
			"snapshotSerializers=./gen/ser.ts",
			"snapshotEnvironment=./gen/snapenv.ts",
			"diff=./gen/diff.ts",
			"customProviderModule=./gen/cov.ts",
			"vcsProvider=./gen/vcs.ts",
			"sdkPath=./gen/otel.mjs",
			"reporters=default",
			"reporters=./gen/rep.ts",
			"setupFiles=./gen/setup.ts",
		]);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"fsModuleCachePath unread",
			"globalSetup computed",
		]);
	});

	it("reports execArgv in every form, a JSX import source and tsconfig paths as keys it can't place", () => {
		const settings = runnerSettings(
			[
				'export default { test: { execArgv: ["--env-file=gen/x.env"] } };',
				"export const a = { test: { execArgv: [] } };",
				'export const b = { oxc: { jsx: { importSource: "../gen" } } };',
				'export const c = { esbuild: { jsxImportSource: "preact" } };',
				"export const d = { resolve: { tsconfigPaths: true } };",
				'config.test.execArgv = ["--import", "./x.mjs"];',
			].join("\n"),
		);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"execArgv unread",
			"execArgv unread",
			"oxc unread",
			"importSource unread",
			"esbuild unread",
			"jsxImportSource unread",
			"tsconfigPaths unread",
			"execArgv unread",
		]);
	});

	it("reads a class's fields and accessors as an object literal's keys, and a deleted member as a key set", () => {
		const settings = runnerSettings(
			[
				"class T {",
				"\tfsModuleCache = true;",
				'\texecArgv: string[] = ["--require", "./gen/x.cjs"];',
				'\t"fsModuleCachePath" = "./gen/cache";',
				"\tdeclare env: Record<string, string>;",
				"\tget dir() {",
				'\t\treturn "./gen";',
				"\t}",
				'\tsetupFiles = ["./gen/setup.ts"];',
				"\tname() {",
				'\t\treturn "x";',
				"\t}",
				"}",
				"const c: any = vitestConfig();",
				"delete c.test.fsModuleCache;",
				'delete (c.test as any)["execArgv"];',
				"delete c?.test!.env;",
				"export default mergeConfig(c, { test: new T() });",
			].join("\n"),
		);
		expect(settings.keys).toEqual([
			"fsModuleCache",
			"execArgv",
			"fsModuleCachePath",
			"env",
			"dir",
			"setupFiles",
			"name",
			"fsModuleCache",
			"execArgv",
			"env",
			"test",
		]);
		expect(settings.values.map(({ key, value }) => `${key}=${value}`)).toEqual([
			"execArgv=--require",
			"execArgv=./gen/x.cjs",
			"setupFiles=./gen/setup.ts",
		]);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"fsModuleCache unread",
			"execArgv unread",
			"fsModuleCachePath unread",
			"env unread",
			"dir unread",
			"fsModuleCache unread",
			"execArgv unread",
			"env unread",
		]);
		expect(settingWhys(imports, "const c: any = vitestConfig();\nexport default c;\n")).toBe("");
	});

	it("reports oxc's, esbuild's and the optimizer's transform options, and inject wherever it is set, as keys it can't place", () => {
		const settings = runnerSettings(
			[
				'export default { oxc: { inject: { $: "./gen/y.mjs" } } };',
				'export const a = { esbuild: { inject: ["./gen/y.mjs"] } };',
				'export const b = { optimizeDeps: { esbuildOptions: { inject: ["./gen/y.mjs"] } } };',
				"export const c = { build: { rollupOptions: { plugins: [inject({ $: name })] } } };",
				"export const d = { oxc: false };",
			].join("\n"),
		);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"oxc unread",
			"inject unread",
			"esbuild unread",
			"inject unread",
			"esbuildOptions unread",
			"inject unread",
			"oxc unread",
		]);
	});

	it("reads a shorthand module key as a name, and a data: template as a scheme", () => {
		const settings = runnerSettings(
			'const include = ["a/*.ts"];\nexport default { test: { include, setupFiles: [`data:text/javascript,${code}`] } };\n',
		);
		expect(settings.unplaced.map(({ call, why }) => `${call} ${why}`)).toEqual([
			"include computed",
			"setupFiles scheme",
		]);
	});
});

describe("computed values", () => {
	it("marks a literal that holds a template's substitution as computed, and no plain one that holds the same text", () => {
		const text = [
			"await import(`./a/${x}.js`);",
			'await import("./b/${}.js");',
			`await import(\`./c/${bs}\${}.js\`);`,
			"const t = `${a}`;",
		].join("\n");
		expect(literals(text).map(({ value, computed }) => [value, computed === true])).toEqual([
			["./a/${}.js", true],
			["./b/${}.js", false],
			["./c/${}.js", false],
			["${}", true],
		]);
		const config = 'export default { test: { setupFiles: [`./s/${x}.ts`, "./t/${}.ts"] } };\n';
		expect(
			runnerSettings(config).values.map(({ value, computed }) => [value, computed === true]),
		).toEqual([
			["./s/${}.ts", true],
			["./t/${}.ts", false],
		]);
	});
});

describe("runtimeSpecifiers", () => {
	it("keeps every kind but type, jsdoc, declare, glob and other", () => {
		const text = [
			'import a from "./static.ts";',
			'import "./bare.ts";',
			'const c = import("./dynamic.ts");',
			'const d = require("./require.cjs");',
			'const e = require.resolve("./resolve.cjs");',
			'const f = new URL("./url.json", import.meta.url);',
			'const g = createRequire(import.meta.url)("./made.cjs");',
			'/// <reference path="./reference.d.ts" />',
			'const h = "./other.ts";',
			'import type { T } from "./type.ts";',
			'const i = import.meta.glob("./glob/*.ts");',
			'/** @type {import("./jsdoc.ts").T} */',
			'declare module "./declare.ts" {}',
		].join("\n");
		expect(runtimeSpecifiers(text).map(({ kind }) => kind)).toEqual([
			"static",
			"bare",
			"dynamic",
			"require",
			"resolve",
			"url",
			"create-require",
			"reference-path",
		]);
	});
});

describe("relativeLiterals", () => {
	it("keeps every literal that starts with ./ or ../, whatever its kind", () => {
		const text = [
			'import type { T } from "../type.ts";',
			'const data = "./data.json";',
			'import "pkg";',
			'const here = ".";',
			'const up = "..";',
			'const absolute = "/abs/x.ts";',
			'const hidden = ".hidden/x.ts";',
			'const loaded = require("../up.cjs");',
		].join("\n");
		expect(relativeLiterals(text).map(({ kind, value }) => [kind, value])).toEqual([
			["type", "../type.ts"],
			["other", "./data.json"],
			["require", "../up.cjs"],
		]);
	});
});

// An open-end sample by its label.
function openEnd(label: string): string {
	const row = OPEN_ENDS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no open-end sample "${label}"`);
	return row[1];
}

// A two-way sample by its label.
function twoWays(label: string): string {
	const row = TWO_WAYS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no two-way sample "${label}"`);
	return row[1];
}

// A division sample by its label, with the dynamic imports it holds.
function division(label: string): readonly [string, readonly string[]] {
	const row = DIVISIONS.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no division sample "${label}"`);
	return [row[1], row[2] ?? []];
}

// A misread-slash sample by its label.
function misread(label: string): string {
	const row = MISREAD_SLASHES.find(([own]) => own === label);
	if (row === undefined) throw new Error(`no misread-slash sample "${label}"`);
	return row[1];
}

type Imports = typeof imports;

// A slash after yield or await used as names or a } and a run of TypeScript's ! on their line, and
// a ! that starts the next line, after which a slash starts a regular expression.
const ASSERTED = {
	yield: 'var yield = 2;\nexports.v = yield! / require("./gen/x.cjs") / 1;\n',
	await: 'var await = 2;\nexports.v = await! / require("./gen/x.cjs") / 1;\n',
	run: 'var yield = 2;\nexports.v = yield!! / require("./gen/x.cjs") / 1;\n',
	spaced: 'var yield = 2;\nexports.v = yield! ! / require("./gen/x.cjs") / 1;\n',
	commented: 'var yield = 2;\nexports.v = yield /*c*/ !! / require("./gen/x.cjs") / 1;\n',
	lineStart: 'function* g(s) {\n\tyield\n\t!/"/.test(s); require("./gen/x.cjs"); //"\n}\n',
	object: 'exports.v = {}! / require("./gen/x.cjs") / 1;\n',
	class: 'exports.v = class {}! / require("./gen/x.cjs") / 1;\n',
	function: 'exports.v = function () {}! / require("./gen/x.cjs") / 1;\n',
	increment: 'var yield = 2;\nexports.v = yield++! / require("./gen/x.cjs") / 1;\n',
	decrement: 'var await = 2;\nexports.v = await--! ! / require("./gen/x.cjs") / 1;\n',
};

// A made require bound in a block, and a call of its name past the block, which it doesn't hold.
const TWO_BLOCKS =
	'import { createRequire } from "node:module";\n{ const r = createRequire(import.meta.url); r("./a.cjs"); }\nr("./b.cjs");';

// Each scanner rule's text in lib/imports.ts, what replaces it in a copy, and its fixture, read
// right by the real scanner and wrong by the copy.
const SCANNER_RULES: readonly (readonly [string, string, string, (lib: Imports) => boolean])[] = [
	[
		"a postfix !, ++ or -- ends a value only on its value's line",
		'if (["!", "++", "--"].includes(token.value))\n\t\treturn !token.line && endsValue(tokens, at - 1, slash);',
		"",
		(lib) => readsDivision(lib.literals, ...division("a non-null value divided in a substitution")),
	],
	[
		"a ] ends a value",
		'if (token.value === "]") return true;',
		"",
		(lib) => readsDivision(lib.literals, ...division("an element divided before a quoted slash")),
	],
	[
		"a block comment that holds a line break counts as one",
		"if (LINE_BREAK.test(text.slice(i, stop))) line = true;",
		"",
		(lib) => readsDivision(lib.literals, COMMENTED_BREAK, ["./gen/y.ts"]),
	],
	[
		"debugger, break and continue start a statement",
		'...["debugger", "break", "continue"],',
		"",
		(lib) =>
			readsDivision(
				lib.literals,
				...division("a regular expression after debugger and a line break"),
			),
	],
	[
		"a label after break or continue ends no value",
		"const label = jump && !token.line;",
		"const label = false;",
		(lib) =>
			readsDivision(
				lib.literals,
				...division("a regular expression after continue, a label and a line break"),
			),
	],
	[
		"a slash after } is read both ways",
		'isPunct(before, "}") || ["yield", "await", "void"].some((word) => isName(before, word));',
		'["yield", "await", "void"].some((word) => isName(before, word));',
		(lib) => lib.scanModule(twoWays("a slash after an object's }")).open,
	],
	[
		"a slash after yield or await is read both ways",
		'["yield", "await", "void"].some((word) => isName(before, word))',
		'["void"].some((word) => isName(before, word))',
		(lib) => lib.scanModule(twoWays("a slash after yield as a name")).open,
	],
	[
		"a slash after a for head's of is read both ways",
		'const headed = isName(before, "of") && before?.head === true;',
		"const headed = false;",
		(lib) => lib.scanModule(twoWays("a slash after of as a name in a for head")).open,
	],
	[
		"a slash after }, ), ], ++ or -- from which a regular expression could be read is refused",
		"slashes.push(i);",
		";",
		(lib) =>
			lib.scanModule(misread("a regular expression after a parenthesized type's )")).unplaced
				.length > 0,
	],
	[
		"a slash after ), ], ++ or -- that the scanner reads as a regular expression is refused",
		'const reads = regex >= 0 && !isPunct(tokens.at(-1), "}");',
		"const reads = false;",
		(lib) => lib.scanModule(misread("a slash after ++ on yield as a name")).unplaced.length > 0,
	],
	[
		"a regular expression could start at a slash only if it compiles",
		"new RegExp(text.slice(start + 1, close), text.slice(close + 1, end));",
		"",
		(lib) => lib.scanModule(SETTLED_SLASHES[0] ?? "").unplaced.length === 0,
	],
	[
		"a slash after void is read both ways",
		'["yield", "await", "void"].some((word) => isName(before, word))',
		'["yield", "await"].some((word) => isName(before, word))',
		(lib) => lib.scanModule(twoWays("a slash after void as a type")).open,
	],
	[
		"a slash after yield! is read both ways",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		"",
		(lib) => lib.scanModule(ASSERTED.yield).open,
	],
	[
		"a slash after await! is read both ways",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		"",
		(lib) => lib.scanModule(ASSERTED.await).open,
	],
	[
		"a slash after yield!! is read both ways",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'if (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		(lib) => lib.scanModule(ASSERTED.run).open,
	],
	[
		"a slash after yield! ! is read both ways",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'if (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		(lib) => lib.scanModule(ASSERTED.spaced).open,
	],
	[
		"a slash after yield, a comment and !! is read both ways",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'if (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		(lib) => lib.scanModule(ASSERTED.commented).open,
	],
	[
		"a ! that starts a line after yield starts an expression",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'while (isPunct(tokens[asserted], "!")) asserted--;',
		(lib) => !lib.scanModule(ASSERTED.lineStart).open,
	],
	[
		"a slash after an object's }! is read both ways",
		'isPunct(before, "}") || ["yield"',
		'isPunct(tokens.at(-1), "}") || ["yield"',
		(lib) => lib.scanModule(ASSERTED.object).open,
	],
	[
		"a slash after a class's }! is read both ways",
		'isPunct(before, "}") || ["yield"',
		'isPunct(tokens.at(-1), "}") || ["yield"',
		(lib) => lib.scanModule(ASSERTED.class).open,
	],
	[
		"a slash after a function's }! is read both ways",
		'isPunct(before, "}") || ["yield"',
		'isPunct(tokens.at(-1), "}") || ["yield"',
		(lib) => lib.scanModule(ASSERTED.function).open,
	],
	[
		"a slash after yield++! is read both ways",
		"return after || headed || counted || typed;",
		"return after || headed || typed;",
		(lib) => lib.scanModule(ASSERTED.increment).open,
	],
	[
		"a slash after await--! ! is read both ways",
		"return after || headed || counted || typed;",
		"return after || headed || typed;",
		(lib) => lib.scanModule(ASSERTED.decrement).open,
	],
	[
		"a slash that starts a line after a token that may end a value leaves the module open",
		"if (line && mayEndValue(tokens, tokens.length - 1) && regexAt(text, i)) lineSlash = true;",
		"",
		(lib) => lib.scanModule(lineSlash("a declaration with no value")).open,
	],
	[
		"a slash on its value's line starts no line",
		"if (line && mayEndValue(tokens, tokens.length - 1) && regexAt(text, i))",
		"if (mayEndValue(tokens, tokens.length - 1) && regexAt(text, i))",
		(lib) => !lib.scanModule("export const q = a / b / c;").open,
	],
	[
		"a slash from which no regular expression compiles divides",
		"new RegExp(text.slice(start + 1, close), text.slice(close + 1, end));",
		"",
		(lib) => NO_PATTERN.every((text) => !lib.scanModule(text).open),
	],
	[
		"a } may end a value before a line's slash",
		'["}", ")", "++", "--"].includes(token.value)',
		'[")", "++", "--"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("a block's }", PLAIN_PATTERN)).open,
	],
	[
		"a statement head's ) may end a value before a line's slash",
		'["}", ")", "++", "--"].includes(token.value)',
		'["}", "++", "--"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("a statement head's )", PLAIN_PATTERN)).open,
	],
	[
		"a ++ may end a value before a line's slash",
		'["}", ")", "++", "--"].includes(token.value)',
		'["}", ")", "--"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("a ++ on its own line", PLAIN_PATTERN)).open,
	],
	[
		"a -- may end a value before a line's slash",
		'["}", ")", "++", "--"].includes(token.value)',
		'["}", ")", "++"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("a -- on its own line", PLAIN_PATTERN)).open,
	],
	[
		"yield may end a value before a line's slash",
		'["yield", "await", "void"].includes(token.value)',
		'["await", "void"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("yield as a name", PLAIN_PATTERN)).open,
	],
	[
		"await may end a value before a line's slash",
		'["yield", "await", "void"].includes(token.value)',
		'["yield", "void"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("await as a name", PLAIN_PATTERN)).open,
	],
	[
		"void may end a type before a line's slash",
		'["yield", "await", "void"].includes(token.value)',
		'["yield", "await"].includes(token.value)',
		(lib) => lib.scanModule(lineSlash("a void type", PLAIN_PATTERN)).open,
	],
	[
		"a slash after TypeScript's ! on yield or await is refused",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		"",
		(lib) => BANGS.every(([, text]) => lib.scanModule(text, lib.moduleOptions("x.cts")).open),
	],
	[
		"a slash after a run of ! on the line of a }, ), ], ++ or -- is refused as one right after it",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		"",
		// Each form needs the step back over the run: without it, none is refused.
		(lib) =>
			BANG_RUNS.some(
				([, file, text]) => lib.scanModule(text, lib.moduleOptions(file)).unplaced.length > 0,
			),
	],
	[
		"a run of ! stops at a ! after a line break, the prefix operator",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'while (isPunct(tokens[asserted], "!")) asserted--;',
		(lib) => lib.scanModule(BANG_AFTER_BREAK).unplaced.length === 0,
	],
	[
		"a ! on a member named yield or await asserts a value",
		'if (dotted || isPunct(tokens[at - 1], "#")) return true;',
		"",
		(lib) =>
			["yield", "await"].every(
				(word) => !lib.scanModule(`exports.v = o.${word}! / require("./gen/x.cjs") / 1;\n`).open,
			),
	],
	[
		"a ! on the line after yield or await is the prefix operator",
		'while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;',
		'while (isPunct(tokens[asserted], "!")) asserted--;',
		(lib) => !lib.scanModule(BANG_LINE_QUOTE, lib.moduleOptions("x.cts")).open,
	],
	[
		"an HTML-like comment is read both ways",
		"if (flips.has(i)) i = lineEnd(text, i);",
		"if (false) i = lineEnd(text, i);",
		(lib) => lib.scanModule(twoWays("an HTML-like comment's opener")).open,
	],
	[
		"a < that starts an expression starts JSX in a .jsx or .tsx file",
		"if (options.jsx !== true) return false;",
		"return false;",
		(lib) => JSX_HIDES.every(([file, text]) => jsxLoads(lib, file, text).join() === "true,false"),
	],
	[
		"an arrow's type parameters in a .tsx file start no JSX",
		'if (next === ",") return true;',
		"",
		(lib) =>
			jsxLoads(lib, "c.tsx", 'export const f = <T,>(x: T) => import("./gen/x.js");\n').join() ===
			"true,false",
	],
	[
		"a <Name>( in a .tsx file is read both ways",
		"points.push(i);\n\t\treturn !flips.has(i);",
		"return true;",
		(lib) => lib.scanModule(TYPE_OR_ELEMENT, lib.moduleOptions("c.tsx")).open,
	],
	[
		"a <Name>( whose JSX can't be read to its end is read as code",
		"failed = place.point;",
		"",
		(lib) => jsxLoads(lib, "c.tsx", TYPE_PARAMETERS).join() === "true,false",
	],
	[
		"a JSX expression's } goes back to the element",
		"endJsx(readJsx(top));",
		"",
		(lib) => jsxLoads(lib, "c.tsx", JSX_HIDES[5]?.[1] ?? "").join() === "true,false",
	],
	[
		"a slash after a > that isn't an arrow's is read both ways",
		'const typed = isPunct(before, ">") && !isPunct(tokens[asserted - 1], "=");',
		"const typed = false;",
		(lib) => lib.scanModule(twoWays("a slash after a type argument list's >")).open,
	],
	[
		"a slash after an arrow is read one way",
		'const typed = isPunct(before, ">") && !isPunct(tokens[asserted - 1], "=");',
		'const typed = isPunct(before, ">");',
		(lib) => !lib.scanModule(ARROW_PATTERN).open,
	],
	[
		"a module that reads two ways is open",
		"return settled(text, first, readModule, same) ? first.read : { ...first.read, open: true };",
		"return first.read;",
		(lib) => lib.scanModule(twoWays("a slash after a function's }")).open,
	],
	[
		"a runner config that reads two ways is open",
		"return settled(text, first, readSettings, same) ? first.read : { ...first.read, open: true };",
		"return first.read;",
		(lib) => lib.runnerSettings("const a = {} / { alias } / 1;\nexport default a;").open,
	],
	[
		"a name after . or # ends a value",
		'if (dotted || isPunct(tokens[at - 1], "#")) return true;',
		"",
		(lib) => readsDivision(lib.literals, ...division("a property named in, divided")),
	],
	[
		"a name after a spread's dots is no member's",
		'isPunct(tokens[at], ".") && !isPunct(tokens[at - 1], ".");',
		'isPunct(tokens[at], ".");',
		(lib) =>
			readsDivision(lib.literals, ...division("a regular expression after a spread's typeof")),
	],
	[
		"a statement head's ) ends no value",
		'if (token.value === ")") return !token.head;',
		'if (token.value === ")") return true;',
		(lib) =>
			readsDivision(lib.literals, ...division("a regular expression after if's parentheses")),
	],
	[
		"of in a for head is a keyword",
		'return !label && !EXPRESSION_KEYWORDS.has(token.value) && !(token.value === "of" && token.head);',
		"return !label && !EXPRESSION_KEYWORDS.has(token.value);",
		(lib) =>
			readsDivision(lib.literals, ...division("a regular expression as a for head's of value")),
	],
	[
		"a template's text that runs to the text's end leaves it open",
		"// The text ends inside the template.\n\t\tunended = true;",
		"// The text ends inside the template.",
		(lib) => lib.scanModule(openEnd("a template")).open,
	],
	[
		"a substitution still open at the end leaves its template open",
		"open: unended || frames.length > 0",
		"open: unended",
		(lib) => lib.scanModule(openEnd("a substitution")).open,
	],
	[
		"a block comment without its end leaves the text open",
		"if (end < 0) unended = true;",
		"",
		(lib) => lib.scanModule(openEnd("a block comment")).open,
	],
	[
		"declare module's name is a declaration",
		'if (declared === null && ambientName(tokens, at)) entry.kind = "declare";',
		'if (declared === null && at < 0) entry.kind = "declare";',
		(lib) =>
			lib
				.scanModule('declare module "./gen/aug.js" {}\nexport {};')
				.literals.every(({ kind }) => kind === "declare"),
	],
	[
		"a /** */ comment's import types and @import tags are read",
		'for (const value of jsdoc(text.slice(i, stop))) found.push({ value, kind: "jsdoc" });',
		"",
		(lib) =>
			lib.literals('/** @type {import("./types.js").T} */\nexport const x = 1;').length === 1,
	],
	[
		"a JSDoc line is read past its leading blanks and *",
		'const comment = written.replace(JSDOC_MARGIN, "$1");',
		"const comment = written;",
		(lib) => lib.literals(`${JSDOC_LINES}\nexport let v;`).length === 1,
	],
	[
		"a triple-slash path is a reference-path",
		'path: "reference-path",',
		'path: "reference-types",',
		(lib) =>
			lib
				.literals('/// <reference path="gen/x.d.ts" />')
				.some(({ kind }) => kind === "reference-path"),
	],
	[
		"a reference attribute tsc reads that the reader doesn't know is reported",
		"if (kind === undefined) unread = true;",
		"if (kind === undefined) unread = false;",
		(lib) => lib.scanModule("/// <reference foo='x' />").unplaced.length === 1,
	],
	[
		"an AMD directive is reported",
		'if (name.startsWith("amd-")) return { found: [], unread: name };',
		"",
		(lib) => lib.scanModule("/// <amd-dependency path='./amd' />").unplaced.length === 1,
	],
	[
		"a file's own require shadows require only in its block",
		'} else if (value === "require" && block !== null) shadows.push(block);',
		'} else if (value === "require" && block !== null) shadows.push(whole);',
		(lib) => lib.literals(OWN_REQUIRE).at(-1)?.kind === "require",
	],
	[
		"a function named require shadows it only at a statement's start",
		'isName(tokens[k + 1], "require") &&\n\t\t\tstartsStatement(tokens, k)',
		'isName(tokens[k + 1], "require")',
		(lib) => lib.literals(NAMED_EXPRESSION).at(-1)?.kind === "require",
	],
	[
		"createRequire's called result is no made require",
		"return close + 1 === end || (close + 1 < end && endsAfter(tokens, close)) ? k : -1;",
		"return k;",
		(lib) =>
			lib.scanModule('const D = createRequire(import.meta.url)("./x.js");\nnew D(file);').unplaced
				.length === 0,
	],
	[
		"a made require keeps its own block's base",
		"return args.length === 1 && base !== undefined && ownBase(tokens, base[0], base[1], bases);",
		"return true;",
		(lib) => lib.scanModule(MADE).unplaced.length === 1,
	],
	[
		"a declared or imported __filename is no module base",
		"if (declares.some((word) => isName(before, word)) || typedLater(tokens, at)) return true;",
		"if (typedLater(tokens, at)) return true;",
		(lib) => whys(lib, REBOUND[13] ?? "") === "other-base",
	],
	[
		"a name an import clause binds is no module base",
		"if (isName(tokens[close + 1], FROM) && isName(tokens[clause], IMPORT)) return true;",
		"",
		(lib) => whys(lib, REBOUND[14] ?? "") === "other-base",
	],
	[
		"an assigned __filename is no module base",
		"if ((updated && !chained(tokens, at)) || writeAfter(tokens, at) !== null) return true;",
		"if (updated && !chained(tokens, at)) return true;",
		(lib) => whys(lib, REBOUND[1] ?? "") === "other-base",
	],
	[
		"an operator's assignment is an assignment",
		'for (; k <= at + 3 && /^[-+*/%&|^<>?]$/.test(tokens[k]?.value ?? ""); k++) {',
		"for (; false; k++) {",
		(lib) => whys(lib, REBOUND[2] ?? "") === "other-base",
	],
	[
		"a parameter or a catch's name is no module base",
		"if (body && (wide || headed(tokens, open))) return true;",
		"",
		(lib) =>
			whys(lib, REBOUND[3] ?? "") === "other-base" && whys(lib, REBOUND[6] ?? "") === "other-base",
	],
	[
		"an arrow's parameter is no module base",
		'if (isPunct(tokens[close + 1], "=") && isPunct(tokens[close + 2], ">")) return true;',
		"",
		(lib) => whys(lib, REBOUND[4] ?? "") === "other-base",
	],
	[
		"a pattern's name is no module base",
		"if (writeAfter(tokens, close) !== null) {",
		"if (false) {",
		(lib) => whys(lib, REBOUND[9] ?? "") === "other-base",
	],
	[
		"a with statement leaves __filename no module base",
		'if (token.value === "with" && isPunct(tokens[k + 1], "(")) filename = false;',
		"",
		(lib) => baseWhys(lib, REBOUND[7] ?? "") === "other-base",
	],
	[
		"an import.meta member the file writes is no module base",
		'else if (["url", "filename"].includes(member.value) && memberWritten(tokens, k + 4))\n\t\t\t\tmeta = false;',
		"",
		(lib) => whys(lib, REBOUND[8] ?? "") === "other-base",
	],
	[
		"import.meta handed on is no module base",
		'if (!isPunct(tokens[k + 3], ".") || member?.type !== "name") meta = false;',
		"if (false) meta = false;",
		(lib) => baseWhys(lib, REBOUND[10] ?? "") === "other-base",
	],
	[
		"another object's require resolves from that one's folder",
		'return call("require", true, isName(owner, "module") && !memberDot(tokens, end - 3));',
		'return call("require");',
		(lib) => whys(lib, REBOUND[11] ?? "") === "other-base",
	],
	[
		"a thread's eval code loads a relative literal from another base",
		"if (loaded.length > 0) {",
		"if (false) {",
		(lib) => whys(lib, "new Worker(\"require('./gen/x.cjs');\", { eval: true });") === "other-base",
	],
	[
		"two bindings holding a call give it no base",
		'if (made.length > 1 || own.length > 0) return "other";',
		'if (made.length > 1 || own.length > 0) return "module";',
		(lib) =>
			lib.scanModule(
				'const load = createRequire(import.meta.url);\nfunction f() {\n\tconst load = createRequire(import.meta.url);\n\tload("./q.js");\n}',
			).unplaced.length === 1,
	],
	[
		"Worker and SharedWorker starts are loading calls",
		'names.workers.has(callee.value) && isName(tokens[calleeStart(tokens, open)], "new")',
		"false",
		(lib) => lib.literals('new Worker("./w.js");').some(({ kind }) => kind === "worker"),
	],
	[
		"vitest is Vitest's vi too",
		'const mockers = new Set(["vi", "vitest"]);',
		'const mockers = new Set(["vi"]);',
		(lib) => lib.literals('vitest.mock("./b.ts");').some(({ kind }) => kind === "mock"),
	],
	[
		"vi and Worker are read under the names an import or a pattern gives them",
		'if ((isName(next, "as") || (isPunct(next, ":") && element)) && renamed?.type === "name") {',
		"if (false) {",
		(lib) =>
			lib.literals(OTHER_NAMES).filter(({ kind }) => kind === "mock" || kind === "worker")
				.length === 4,
	],
	[
		"a --> at the text's start is read both ways",
		'(text.startsWith("-->", i) && (line || count === 0))',
		'(text.startsWith("-->", i) && line)',
		(lib) => lib.scanModule(twoWays("an HTML-like comment's closer at the text's start")).open,
	],
	[
		"a --> inside a line is read one way",
		'(text.startsWith("-->", i) && (line || count === 0))',
		'text.startsWith("-->", i)',
		(lib) => !lib.scanModule(MID_LINE_CLOSER).open,
	],
	[
		"readings that differ in an unplaced call alone differ",
		COMPARISON,
		comparisonWithout("unplaced"),
		(lib) =>
			lib.scanModule(twoWays("a slash whose readings differ in an unplaced call alone")).open,
	],
	[
		"a module past READINGS readings is one the scanner can't read",
		"if (seen.size > READINGS) return false;",
		"if (seen.size > READINGS) return true;",
		(lib) => lib.scanModule(MANY_READINGS).open,
	],
	[
		"a runner config's readings are compared by their module keys' values",
		COMPARISON,
		comparisonWithout("values"),
		(lib) => lib.runnerSettings(SETTINGS_VALUES).open,
	],
	[
		"a runner config's readings are compared by their unplaced items",
		COMPARISON,
		comparisonWithout("unplaced"),
		(lib) => lib.runnerSettings(SETTINGS_UNPLACED).open,
	],
	[
		"a name declared as vi or Worker is one",
		'} else if (!isPunct(next, "(") && !isPunct(next, ".") && endsAfter(tokens, k)) {',
		"} else if (false) {",
		(lib) =>
			JSON.stringify(lib.literals(DECLARED_NAMES).map(({ kind }) => kind)) === '["mock","worker"]',
	],
	[
		"module is a loading name",
		'if (name === "module") return "module";',
		"",
		(lib) => whys(lib, 'module["require"]("./x.cjs");').includes("unread"),
	],
	[
		"an ES module's __filename is no module base",
		"let filename = !esm;",
		"let filename = true;",
		(lib) => esWhys(lib, ES_GLOBALS[0] ?? "") === "other-base",
	],
	[
		"an ES module's bare require is no module base",
		'return call("require", true, names.bases.commonjs);',
		'return call("require");',
		(lib) => esWhys(lib, ES_GLOBALS[1] ?? "") === "other-base",
	],
	[
		"an ES module's require.resolve is no module base",
		'if (bound === "node" && !names.bases.commonjs) return call("resolve", true, false);',
		"",
		(lib) => esWhys(lib, ES_GLOBALS[2] ?? "") === "other-base",
	],
	[
		"an ES module's module.require is no module base",
		'if (callee.value === "require" && member && !names.bases.commonjs) {',
		"if (false) {",
		(lib) => esWhys(lib, ES_GLOBALS[3] ?? "") === "other-base",
	],
	[
		"a string that names __filename leaves it no module base",
		'if (found.some(({ value }) => value.includes("__filename"))) filename = false;',
		"",
		(lib) => whys(lib, REBOUND[17] ?? "") === "other-base",
	],
	[
		"eval leaves __filename no module base",
		'if (isName(token, "eval") && !owned) filename = false;',
		"",
		(lib) => whys(lib, EVAL_BASE).includes("other-base"),
	],
	[
		"another object's __filename, or a key so named, leaves it no module base",
		'if (isName(token, "__filename") && (owned || keyed(tokens, k))) filename = false;',
		"",
		(lib) =>
			whys(lib, REBOUND[15] ?? "") === "other-base" &&
			baseWhys(lib, REBOUND[16] ?? "") === "other-base",
	],
	[
		"a lone arrow parameter is no module base",
		'if (isPunct(tokens[at + 1], "=") && isPunct(tokens[at + 2], ">")) return true;',
		"",
		(lib) => whys(lib, REBOUND[18] ?? "") === "other-base",
	],
	[
		"a bracket member of a loading name is reported",
		'if (isPunct(next, "[") && isPunct(tokens[at + 2], "]")) return true;',
		'if (isPunct(next, "[")) return true;',
		(lib) => whys(lib, 'await vi["importActual"]("./e.ts");') === "unread",
	],
	[
		"a member of require the reader doesn't know is reported",
		"return REQUIRE_MEMBERS.has(property);",
		"return true;",
		(lib) => whys(lib, "require.call(null, p);") === "unread",
	],
	[
		"a vi method taken off vi is reported",
		'if (kind === "mocker") return !MOCKS.has(property) || called;',
		'if (kind === "mocker") return true;',
		(lib) => whys(lib, "export const ia = vi.importActual;") === "unread",
	],
	[
		"a thread start is read only with new and a call, or as an alias",
		'if (kind === "worker") return isName(tokens[chainStart(tokens, at) - 1], "new");',
		'if (kind === "worker") return true;',
		(lib) => whys(lib, 'Worker("./f.js");') === "unread",
	],
	[
		"eval and the Function constructor are reported wherever they stand",
		'if (kind === "eval" || kind === "function" || read.ref.wrapped) return false;',
		"if (read.ref.wrapped) return false;",
		(lib) => whys(lib, 'eval("x");') === "unread" && whys(lib, 'Function("x");') === "unread",
	],
	[
		"a made require's members but resolve, main and cache are reported",
		'if (kind === "made") return property === "resolve" ? called : REQUIRE_MEMBERS.has(property);',
		'if (kind === "made") return true;',
		(lib) =>
			whys(lib, "const load = createRequire(import.meta.url);\nload.call(null, p);") === "unread",
	],
	[
		"a made require's alias is reported, as the reader doesn't follow it",
		'return ["require", "mocker", "worker", "maker"].includes(kind) && !member;',
		"return !member;",
		(lib) =>
			whys(lib, "const load = createRequire(import.meta.url);\nconst again = load;") === "unread",
	],
	[
		"createRequire's result is read only called, its resolve called or bound to a name",
		"return names.held.has(at);",
		"return true;",
		(lib) => whys(lib, "handle(createRequire(import.meta.url));") === "unread",
	],
	[
		"node:module's loader is reported on any object",
		'return INTERNAL_MEMBERS.has(name) ? "internal" : null;',
		"return null;",
		(lib) => whys(lib, "loader._load(p);") === "unread",
	],
	[
		"a name bound to a loading module as a whole is a loading name",
		'if (names.modules.has(name)) return "namespace";',
		"",
		(lib) => whys(lib, 'import * as V from "vitest";\nawait V["vi"].importActual(p);') === "unread",
	],
	[
		"a binding of require but the reader's own is reported",
		'if (kind !== "require" || imported(tokens, at)) return true;',
		"return true;",
		(lib) => whys(lib, "function f(require) {\n\trequire(p);\n}").includes("unread"),
	],
	[
		"a file's own binding of a loading name reads that binding",
		"if (!member && local === true && !rebinds(tokens, k)) continue;",
		"",
		(lib) =>
			whys(lib, "export function own(vitest: object): void {\n\tlist.push(vitest);\n}") === "",
	],
	[
		"a type annotation reads a loading name harmlessly",
		"if (typeName(tokens, at)) return true;",
		"",
		(lib) => whys(lib, "let w: Worker;\nfunction g(f: Function): void {}") === "",
	],
	[
		"a key of an object, a type or a class names no loading value",
		"if (keyed && lead) return true;",
		"",
		(lib) => whys(lib, "const o = { eval: true };\ninterface I { readonly module: string }") === "",
	],
	[
		"a comparison reads a loading name harmlessly",
		'if (["typeof", "compare", "mock", "expect"].includes(read.place)) return true;',
		'if (["typeof", "mock", "expect"].includes(read.place)) return true;',
		(lib) => whys(lib, "if (module === x) {}") === "",
	],
	[
		"a loading name in a place the reader doesn't read is reported",
		'if (read.place !== "member") return false;',
		'if (read.place !== "member") return true;',
		(lib) =>
			['new (Worker)("./f.js");', "[p].map(require);", "(() => 0, require)(p);"].every(
				(text) => whys(lib, text) === "unread",
			),
	],
	[
		"a maker reached through a call or parentheses is bound",
		"(at === start || memberDot(tokens, at - 1)),",
		"at === start,",
		(lib) =>
			lib
				.literals(
					'const load = require("node:module").createRequire(import.meta.url);\nload("./h.cjs");',
				)
				.some(({ kind }) => kind === "create-require"),
	],
	[
		"a thread start's eval code is read as a module",
		"evaluated.set(literal, scan.literals);",
		"",
		(lib) =>
			lib
				.literals("new Worker(\"require('./gen/x.cjs');\", { eval: true });")
				.some(({ kind }) => kind === "require"),
	],
	[
		"a call's type arguments are read past",
		'const typed = isPunct(tokens[open - 1], ">") ? typeArgumentsStart(tokens, open - 1) : -1;',
		"const typed = -1;",
		(lib) =>
			lib
				.literals('await vi.importActual<typeof import("node:fs")>("./a.ts");')
				.some(({ kind }) => kind === "mock"),
	],
	[
		"an arrow's > closes no type arguments",
		'if (isPunct(tokens[close - 1], "=")) return -1;',
		"",
		(lib) =>
			lib.scanModule('await vi.importActual<T>("./a.ts");\nvi.mock(import("./g.ts"), () => ({}));')
				.unplaced.length === 0,
	],
	[
		"Vitest's mock calls are loading calls",
		'if (mocker && MOCKS.has(callee.value)) return call("mock");',
		"",
		(lib) => lib.literals('vi.mock("./a.ts");').some(({ kind }) => kind === "mock"),
	],
	[
		"parentheses around an argument are read through",
		'while (isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to - 1) {',
		"while (false) {",
		(lib) => placedBy(lib, 'export const m = await import(("./gen/x.ts"));', "dynamic"),
	],
	[
		"a conditional gives each branch the call's kind",
		"if (question >= 0) {",
		"if (question < -1) {",
		(lib) => placedBy(lib, 'export const m = await import(flag ? "./a.ts" : "./b.ts");', "dynamic"),
	],
	[
		"a conditional nested in a then branch is read through",
		"if (conditional(tokens, token, at)) nested++;",
		"if (false) nested++;",
		(lib) => placedBy(lib, THEN_NESTED, "dynamic"),
	],
	[
		"an as or satisfies cast is read through",
		"if (cast >= 0) {\n\t\tconst past = pastArguments(tokens, cast + 1, to);",
		"if (false) {\n\t\tconst past = to;",
		(lib) => placedBy(lib, 'export const m = await import(("./gen/y.ts") as string);', "dynamic"),
	],
	[
		"a URL made from a literal places the call",
		"return urlShape(tokens, from, to) ?? (joined(tokens, from, to) ? MIXED : COMPUTED);",
		"return joined(tokens, from, to) ? MIXED : COMPUTED;",
		(lib) =>
			placedBy(
				lib,
				'export const m = await import(new URL("./u.ts", import.meta.url).href);',
				"url",
			),
	],
	[
		"a literal joined to another part with + is reported as joined",
		"return urlShape(tokens, from, to) ?? (joined(tokens, from, to) ? MIXED : COMPUTED);",
		"return urlShape(tokens, from, to) ?? COMPUTED;",
		(lib) => whys(lib, 'require("./gen/" + name);') === "mixed",
	],
	[
		"a template whose fixed text starts with a scheme is reported as one",
		"step(tokens, at) > at + 1 &&",
		"false &&",
		(lib) => whys(lib, "await import(`data:text/javascript,${source}`);") === "scheme",
	],
	[
		"a legacy octal escape is cooked as a script reads it",
		"const octal = OCTAL.exec(text)?.[0];",
		"const octal = undefined;",
		(lib) => lib.literals(LONG_ESCAPES)[0]?.value === "./gen/x.cjs",
	],
	[
		"a code point escape is read to its closing brace",
		"const braced = BRACED.exec(text);",
		"const braced = BRACED.exec(text.slice(0, at + 66));",
		(lib) =>
			lib.literals(LONG_ESCAPES)[1]?.value === "./gen/x.cjs" &&
			lib.literals(LONG_ESCAPES)[2]?.kind === "require",
	],
	[
		"a template's scheme is read past C0 controls and spaces at either end",
		'urlValue(value).replace(/[\\t\\n\\r]/g, "")',
		'value.replace(/[\\t\\n\\r]/g, "")',
		(lib) => whys(lib, "await import(` data:text/javascript,${source}`);") === "scheme",
	],
	[
		"a template's scheme is read with its tabs and line breaks taken out",
		'urlValue(value).replace(/[\\t\\n\\r]/g, "")',
		"urlValue(value)",
		(lib) => whys(lib, "await import(`da\tta:text/javascript,${source}`);") === "scheme",
	],
	[
		"a second argument to require or a resolve is reported",
		"if (args.length > 1 && call.loads && RESOLVED_ALONE.has(call.kind)) {",
		"if (false) {",
		(lib) => whys(lib, 'require.resolve("./x.js", { paths: [dir] });') === "second-argument",
	],
	[
		"importMock may load a __mocks__ file",
		'if (name === "importMock") return true;',
		"",
		(lib) => whys(lib, 'await vi.importMock("zod");') === "mocked",
	],
	[
		"a mock call without a factory may load a __mocks__ file",
		"if (second === undefined) return true;",
		"if (second === undefined) return false;",
		(lib) => whys(lib, 'vi.mock("zod");') === "mocked",
	],
	[
		"a mock call's options but { spy: true } may load a __mocks__ file",
		"last === start + 4 &&",
		"true ||",
		(lib) => whys(lib, 'vi.mock("zod", {});') === "mocked",
	],
	[
		"a mock call with a factory written in place loads no __mocks__ file",
		'return isPunct(tokens[body], "=") && isPunct(tokens[body + 1], ">") && body + 2 < end;',
		"return false;",
		(lib) => whys(lib, 'vi.mock("zod", () => ({}));') === "",
	],
	[
		"a top-level constant loaded by name is checked",
		'for (const { at, url } of constant ?? []) take(at, url ? "url" : call.kind);',
		"",
		(lib) =>
			lib
				.scanModule('const p = "./gen/x.ts";\nexport const m = await import(p);')
				.literals.some(({ kind }) => kind === "dynamic"),
	],
	[
		"a template's substitution marks its literal as computed",
		"entry.computed = true;",
		"",
		(lib) => lib.literals("await import(`./a/${x}.js`);")[0]?.computed === true,
	],
	[
		"the module runner's loaders are refused as names",
		'if (token.type === "name" && RUNNER_NAME.test(token.value)) report(token.value, k);',
		"if (false) report(token.value, k);",
		(lib) => whys(lib, 'await __vite_ssr_import__("../gen/x.mjs");') === "unread",
	],
	[
		"Vitest's globals are refused as a name or a string",
		"else if (word !== null && VITEST_GLOBAL.test(word)) report(word, k);",
		"",
		(lib) =>
			whys(lib, 'await __vitest_mocker__.importMock("zod", import.meta.url);') === "unread" &&
			whys(lib, 'await globalThis["__vitest_mocker__"].importActual("./x.js");') === "unread",
	],
	[
		"the global object is read only by name",
		"else if (globals.has(k) && !globalRead(tokens, found, k)) report(token.value, k);",
		"",
		(lib) => whys(lib, 'await globalThis[key].importActual("./x.js");') === "unread",
	],
	[
		"a spread hands the whole global object on",
		'const spread = isPunct(tokens[at - 2], ".");',
		"const spread = false;",
		(lib) => whys(lib, "export const all = { ...globalThis };") === "unread",
	],
	[
		"the global object's eval and Function run code",
		'if (isPunct(after, ".") && name?.type === "name") return !GLOBAL_CODE.has(name.value);',
		'if (isPunct(after, ".") && name?.type === "name") return true;',
		(lib) => whys(lib, "globalThis.eval(text);") === "unread",
	],
	[
		"a name an import binds is no global object",
		"if (!GLOBAL_OBJECTS.has(token.value) || imports.has(token.value)) return false;",
		"if (!GLOBAL_OBJECTS.has(token.value)) return false;",
		(lib) => whys(lib, 'import { self } from "./x.ts";\nuse(self);') === "",
	],
	[
		"a pattern's key binds no name",
		'if (isPunct(tokens[key + 1], ":")) at = key + 2;',
		'if (isPunct(tokens[key + 1], ":") && inner !== at) at = key + 2;',
		(lib) =>
			whys(
				lib,
				'const { vi: w } = await import("vitest");\nawait vi["importActual"]("./e.ts");',
			) === "unread",
	],
	[
		"a declaration in a pattern holds in the block around it",
		"if (blockAt(tokens, open)) return { start: open, end: argumentsOf(tokens, open).close };",
		"return { start: open, end: argumentsOf(tokens, open).close };",
		(lib) => whys(lib, "const { module } = claim;\nuse(module);") === "",
	],
	[
		"an object type in a return type is no function body",
		'if (depth === 0 && isPunct(token, "{") && !TYPE_LEADS.has(tokens[k - 1]?.value ?? "")) return k;',
		'if (depth === 0 && isPunct(token, "{")) return k;',
		(lib) => whys(lib, "function f(window: W): { readonly a: 1 } {\n\treturn g(window);\n}") === "",
	],
	[
		"a member chain stands where its first name does",
		"const start = chainStart(tokens, at);",
		"const start = at;",
		(lib) => whys(lib, "if (window.self === window.top) {}") === "",
	],
	[
		"a member is read past a non-null assertion",
		'const last = isPunct(tokens[end + 1], "!") && !isPunct(tokens[end + 2], "=") ? end + 1 : end;',
		"const last = end;",
		(lib) => whys(lib, 'window.top!.alert("x");') === "",
	],
	[
		"typeof and in read the global object",
		'if (inert && operandOf(tokens, start, ["typeof", "in", "instanceof"])) return true;',
		"",
		(lib) =>
			whys(lib, 'export const t = typeof window;\nexport const has = "x" in globalThis;') === "",
	],
	[
		"a cast in parentheses reads the global object's member",
		"if (grouped && cast && member(argumentsOf(tokens, start - 1).close)) return true;",
		"",
		(lib) => whys(lib, "(globalThis as { gc?: () => void }).gc?.();") === "",
	],
	[
		"a thread start's options are read",
		"if (options !== undefined && !threadOptions(tokens, options[0], options[1])) {",
		"if (false) {",
		(lib) => whys(lib, `${WT}new Worker(${LISTED_WORKER}, { execArgv: [] });`) === "unread",
	],
	[
		"a thread start's env is refused",
		'return !["execArgv", "env"].includes(key.value);',
		'return key.value !== "execArgv";',
		(lib) =>
			whys(lib, `${WT}new Worker(${LISTED_WORKER}, { env: { NODE_OPTIONS: "--require x" } });`) ===
			"unread",
	],
	[
		"a built-in's or process's member outside the census is refused",
		"if (!allowed || handsBack(tokens, use, names)) {",
		"if (handsBack(tokens, use, names)) {",
		(lib) => whys(lib, "process.dlopen({ exports: {} }, file);") === "unread",
	],
	[
		"a loading module handed on whole is refused",
		"? !LOADING_BUILTINS.has(use.module)",
		"? true",
		(lib) => whys(lib, 'import inspector from "node:inspector";\nhandle(inspector);') === "unread",
	],
	[
		"a loading module's member by a string key is refused",
		"!(use.keyed && LOADING_BUILTINS.has(use.module));",
		"true;",
		(lib) =>
			whys(lib, 'export const W = process.getBuiltinModule("worker_threads")["Worker"];') ===
			"unread",
	],
	[
		"getBuiltinModule takes one literal",
		'const loads = module === "process" && name === "getBuiltinModule" && !placedLoad(at);',
		"const loads = false;",
		(lib) => whys(lib, "export const m = process.getBuiltinModule(name);") === "unread",
	],
	[
		"ShadowRealm is refused by name",
		'const shadow = SHADOW_REALM.test(word) || (token.type === "string" && SHADOW_FLAG.test(word));',
		"const shadow = false;",
		(lib) => whys(lib, "new ShadowRealm().evaluate(text);") === "unread",
	],
	[
		"node:sqlite's extensions are refused",
		"const extension = SQLITE_EXTENSION.test(word);",
		"const extension = false;",
		(lib) => whys(lib, 'new DatabaseSync(":memory:", { allowExtension: true });') === "unread",
	],
	[
		"a made require's cache is no member it reads",
		'const REQUIRE_MEMBERS = new Set(["resolve", "main"]);',
		'const REQUIRE_MEMBERS = new Set(["resolve", "main", "cache"]);',
		(lib) =>
			whys(lib, "const req = createRequire(import.meta.url);\nexport const m = req.cache[key];") ===
			"unread",
	],
	[
		"the global object's process is process",
		'if (dotted && !(owned && token.value === "process")) return;',
		"if (dotted) return;",
		(lib) => whys(lib, 'globalThis.process.binding("fs");') === "unread",
	],
	[
		"a keyed call reads a built-in's one key",
		"const key = keyedCall(tokens, found, start, end);",
		"const key = null;",
		(lib) => whys(lib, BUILTIN_READS[7] ?? "") === "",
	],
	[
		"a type query reads a built-in's types alone",
		'if (operandOf(tokens, start, ["typeof"]) && plainRead(tokens, end)) return;',
		"",
		(lib) => whys(lib, BUILTIN_READS[11] ?? "") === "",
	],
	[
		"a file's own process is no built-in",
		'const module = named && !local ? "process" : moduleAt(token.value, k);',
		'const module = named ? "process" : moduleAt(token.value, k);',
		(lib) => whys(lib, BUILTIN_READS[12] ?? "") === "",
	],
	[
		"a node child is refused unless it runs a placed script with plain options",
		"if (script === undefined || !placedScript(tokens, script) || !plainOptions(tokens, third))",
		"if (false)",
		(lib) => whys(lib, `${CP}execFileSync(process.execPath, ["-e", "0"]);`) === "unread",
	],
	[
		"a node child on argv it can't read is refused",
		"argumentsOf(tokens, second[0]).close !== second[1] - 1\n\t\t) {\n\t\t\treport();",
		"argumentsOf(tokens, second[0]).close !== second[1] - 1\n\t\t) {",
		(lib) => whys(lib, `${CP}spawn(process.execPath, args, { stdio: "inherit" });`) === "unread",
	],
	[
		"a fork is refused unless it runs a placed module with plain options",
		"if (first === undefined || !placedScript(tokens, first) || !plainOptions(tokens, options))",
		"if (false)",
		(lib) => whys(lib, `${CP}fork(path.join(dir, "h.cjs"));`) === "unread",
	],
	[
		"a shell that names node is refused",
		"if (unread || commandCode(line)) report();",
		"if (unread) report();",
		(lib) => whys(lib, `${CP}exec("node -e 1");`) === "unread",
	],
	[
		"a name bound to node's path is node",
		"bound.set(token.value, [...(bound.get(token.value) ?? []), value]);",
		"",
		(lib) =>
			whys(lib, `${CP}const node = process.execPath;\nspawnSync(node, [${PLACED_SCRIPT}]);`) === "",
	],
	[
		"a node child's or a fork's environment is refused, whatever it holds",
		'return !["env", "execArgv", "execPath"].includes(key.value);',
		'return !["execArgv", "execPath"].includes(key.value);',
		(lib) =>
			whys(
				lib,
				`${CP}spawn(process.execPath, [${PLACED_SCRIPT}], { env: { NODE_OPTIONS: "--require ./x.cjs" } });`,
			) === "unread",
	],
	[
		"a script a const binds once is placed",
		"return made(only + 2, valueEnd(tokens, only + 2));",
		"return false;",
		(lib) => whys(lib, CHILD_READS[1] ?? "") === "",
	],
	[
		"only node:child_process's calls start a child",
		": (bound?.call ?? null);",
		": (bound?.call ?? token.value);",
		(lib) => whys(lib, CHILD_READS[6] ?? "") === "",
	],
	[
		"node:vm is refused by any form that loads it",
		'if (RUNTIME_KINDS.has(entry.kind ?? "") || builtinCall(tokens, k)) report("vm", k);',
		"",
		(lib) => whys(lib, 'import vm from "node:vm";') === "unread",
	],
	[
		"node:vm by getBuiltinModule is refused",
		'isName(tokens[at - 2], "getBuiltinModule")',
		"false",
		(lib) => whys(lib, 'export const vm = process.getBuiltinModule("vm");') === "unread",
	],
	[
		"node:vm's code-running names are refused on any object",
		"if (name !== null && VM_CODE.has(name)) report(name, k);",
		"if (false) report(name, k);",
		(lib) => whys(lib, "sandbox.runInContext(text, context);") === "unread",
	],
	[
		"a code-running name by a string key is a member",
		'return bracket && isPunct(tokens[at + 1], "]") ? wordAt(tokens, found, at) : null;',
		"return null;",
		(lib) => whys(lib, 'sandbox["compileFunction"](text)();') === "unread",
	],
	[
		"a code-running name a pattern takes is a member",
		"return patternStart(tokens, open) < 0 ? null : token.value;",
		"return null;",
		(lib) => whys(lib, "const { runInNewContext } = sandbox;") === "unread",
	],
	[
		"a .constructor read that is called or held is refused",
		'else if (name === "constructor" && !constructorRead(tokens, k)) report(name, k);',
		"",
		(lib) => whys(lib, "const F = (() => {}).constructor;\nF(text)();") === "unread",
	],
	[
		"a constructor's name is read",
		'if (isPunct(next, ".") && isName(tokens[at + 2], "name")) return true;',
		"",
		(lib) => whys(lib, "export const n = error.constructor.name;") === "",
	],
	[
		"a constructor compared is read",
		'const comparedTo = (isPunct(next, "=") || isPunct(next, "!")) && isPunct(tokens[at + 2], "=");',
		"const comparedTo = false;",
		(lib) => whys(lib, "if (x.constructor === Object) {}") === "",
	],
	[
		"import.meta as a value is unread",
		'if (!isPunct(tokens[at], ".") || name?.type !== "name") report("meta", k);',
		'if (!isPunct(tokens[at], ".") || name?.type !== "name") void k;',
		(lib) => whys(lib, "export const m = import.meta;") === "unread",
	],
	[
		"a glob of import.meta through a wrapper is unread",
		"if (asserted || optional || !plainGlob(tokens, at + 1)) report(name.value, k);",
		"",
		(lib) => whys(lib, 'export const g = (import.meta.glob)("./gen/*.ts");') === "unread",
	],
	[
		"import.meta.vitest is read through members by name only",
		'} else if (name.value === "vitest" && !namedChain(tokens, at + 2)) report(name.value, k);',
		"}",
		(lib) =>
			whys(lib, 'export const v = import.meta.vitest["vi"].importActual("./gen/x.ts");') ===
			"unread",
	],
	[
		"a computed key after import.meta.vitest's members is unread",
		'isPunct(tokens[dot], "[") || (isPunct(tokens[dot], ".") && isPunct(tokens[dot + 1], "["));',
		"false;",
		(lib) =>
			whys(lib, 'export const v = import.meta.vitest.vitest["importActual"]("./gen/x.ts");') ===
			"unread",
	],
	[
		"a runner config's env is unread whatever it holds",
		'...["execArgv", "env"],',
		'...["execArgv"],',
		(lib) => settingWhys(lib, 'export default { test: { env: { FOO: "bar" } } };') === "unread",
	],
	[
		"an env read below another object than process is unread",
		'\t\t\tword === "env" &&\n',
		"\t\t\tfalse &&\n",
		(lib) =>
			settingWhys(
				lib,
				'const config = factory();\nconfig.test.env.LD_PRELOAD = "./gen/x.so";\nexport default config;',
			) === "unread",
	],
	[
		"a key named for one of Node's own variables is unread",
		"if (UNREAD_KEYS.has(key) || prefix || NODE_ENV.test(key)) {",
		"if (UNREAD_KEYS.has(key) || prefix) {",
		(lib) =>
			settingWhys(lib, 'export const extra = { NODE_OPTIONS: "--require ./gen/x.cjs" };') ===
			"unread",
	],
	[
		"Object.assign sets keys no key reader sees",
		'...["Reflect", "defineProperty", "defineProperties", "fromEntries", "assign"],',
		'...["Reflect", "defineProperty", "defineProperties", "fromEntries"],',
		(lib) =>
			settingWhys(lib, "const config = factory();\nObject.assign(config.test, extra);") ===
			"unread",
	],
	[
		"an envPrefix that takes NODE_ in is unread",
		"return items.length === 1 && items.every(vite);",
		"return true;",
		(lib) => settingWhys(lib, 'export default { envPrefix: ["VITE_", "NODE_"] };') === "unread",
	],
	[
		"an envPrefix of VITE_ twice is unread",
		"return items.length === 1 && items.every(vite);",
		"return items.every(vite);",
		(lib) => settingWhys(lib, 'export default { envPrefix: ["VITE_", "VITE_"] };') === "unread",
	],
	[
		"a mode with a path separator is unread",
		'if (key === "mode" && !plainMode(tokens, found, start, end)) {',
		"if (false) {",
		(lib) =>
			settingWhys(lib, 'export default { test: { mode: "x/../../../e2e/vars" } };') === "unread",
	],
	[
		"a mode with .. is unread",
		"return value !== null && !/[\\\\/]|\\.\\./.test(value);",
		"return value !== null && !/[\\\\/]/.test(value);",
		(lib) => settingWhys(lib, 'export default { mode: "a..b" };') === "unread",
	],
	[
		"a mode deleted is unread",
		'key === "envPrefix" || key === "mode";',
		'key === "envPrefix";',
		(lib) =>
			settingWhys(lib, "const c = { test: {} };\ndelete c.test.mode;\nexport default c;") ===
			"unread",
	],
	[
		"an env set through a member is read",
		"settle(token.value, k, value, valueEnd(tokens, value));",
		"",
		(lib) =>
			settingWhys(lib, 'const c = { test: {} };\nc.test.env = { FOO: "x" };\nexport default c;') ===
			"unread",
	],
	[
		"a module key set through brackets is read",
		"settle(key, k, value, valueEnd(tokens, value));",
		"",
		(lib) =>
			settingWhys(
				lib,
				'const c = { test: {} };\nc.test["setupFiles"] = name;\nexport default c;',
			) === "computed",
	],
	[
		"the keys Vitest loads modules by are module keys",
		'...["environment", "runner", "snapshotSerializers", "snapshotEnvironment", "diff"],',
		"",
		(lib) => settingWhys(lib, "export default { test: { environment: name } };") === "computed",
	],
	[
		"Vitest's file module cache folder is a key a runner config may not set",
		'...["fsModuleCache", "fsModuleCachePath", "dir"],',
		'...["fsModuleCache", "dir"],',
		(lib) =>
			settingWhys(lib, 'export default { test: { fsModuleCachePath: "gen/cache" } };') === "unread",
	],
	[
		"Vitest's file module cache is a key a runner config may not set",
		'...["fsModuleCache", "fsModuleCachePath", "dir"],',
		'...["fsModuleCachePath", "dir"],',
		(lib) => settingWhys(lib, "export default { test: { fsModuleCache: true } };") === "unread",
	],
	[
		"a class field's key is read as an object literal's",
		"settle(key, k, equals + 1, valueEnd(tokens, equals + 1));",
		"",
		(lib) =>
			settingWhys(
				lib,
				"class T {\n\tfsModuleCache = true;\n}\nexport default { test: new T() };",
			) === "unread",
	],
	[
		"a class accessor's key is read as an object literal's",
		'} else if (!isPunct(after, "(") || isName(lead, "get") || isName(lead, "set")) {',
		"} else if (false) {",
		(lib) =>
			settingWhys(
				lib,
				"class T {\n\tget fsModuleCache() {\n\t\treturn true;\n\t}\n}\nexport default { test: new T() };",
			) === "unread",
	],
	[
		"a deleted member is a key set",
		"removed(token.value, k, next);",
		"",
		(lib) =>
			settingWhys(
				lib,
				"const c: any = vitestConfig();\ndelete c.test.fsModuleCache;\nexport default c;",
			) === "unread",
	],
	[
		"a member deleted through brackets is a key set",
		"removed(key, k, close + 1);",
		"",
		(lib) =>
			settingWhys(
				lib,
				'const c: any = vitestConfig();\ndelete c.test["fsModuleCache"];\nexport default c;',
			) === "unread",
	],
	[
		"a deleted member's chain is read past parentheses and a cast",
		"if (open <= 0 || !(endsValue(tokens, callee) || memberBracket(tokens, open)))\n\t\t\t\treturn Math.max(open, 0);",
		"if (open <= 0 || endsValue(tokens, callee)) return Math.max(open, 0);",
		(lib) =>
			settingWhys(
				lib,
				"const c: any = vitestConfig();\ndelete (c.test as any).fsModuleCache;\nexport default c;",
			) === "unread",
	],
	[
		"the global object's process by a plain or template key is process",
		"if (bracketed && globalOwner(tokens, open - 1)) {",
		"if (false) {",
		(lib) => whys(lib, 'globalThis["process"].env.NODE_OPTIONS = "--require x";') === "unread",
	],
	[
		"Reflect.get's value of the global object's process is process",
		'after("process", chainStart(tokens, call - 1), argumentsOf(tokens, call).close);',
		"",
		(lib) =>
			whys(lib, 'Reflect.get(globalThis, "process").env.NODE_OPTIONS = "--require x";') ===
			"unread",
	],
	[
		"a keyed call that sets the global object's process uses it whole",
		'} else if (callee !== "Reflect.has") use("process", null, at);',
		"}",
		(lib) =>
			whys(lib, 'Object.defineProperty(globalThis, "process", { value: fake });') === "unread",
	],
	[
		"Vitest's stubGlobal of process uses it whole",
		'if (tokens[call - 1]?.value === "stubGlobal" && first?.[0] === at && first[1] === close) {',
		"if (false) {",
		(lib) =>
			whys(lib, 'import { vi } from "vitest";\nvi.stubGlobal("process", fake);') ===
			"unread unread",
	],
	[
		"a name before the colon of a conditional's first branch is no key",
		'if (isPunct(tokens[at + 1], ":")) return !branched(tokens, at);',
		'if (isPunct(tokens[at + 1], ":")) return true;',
		(lib) => whys(lib, "export const p = flag ? process : null;") === "unread",
	],
	[
		"an optional member's ? is no conditional's",
		'if (conditional(tokens, token, k) && !isPunct(tokens[k + 1], ":")) return true;',
		"if (conditional(tokens, token, k)) return true;",
		(lib) => whys(lib, "export interface I {\n\ta?: string\n\tprocess: number\n}") === "",
	],
	[
		"a factory's cache setting is false",
		"\t\t\toff >= 0 &&\n",
		"",
		(lib) =>
			!lib.cacheOff(
				"export const vitestConfig = () => ({ test: { fsModuleCache: true } });",
				"vitestConfig",
			),
	],
	[
		"a factory's cache setting with a spread after it doesn't turn the cache off",
		"after.every((key) => key !== null)",
		"true",
		(lib) =>
			!lib.cacheOff(
				"export const vitestConfig = () => ({ test: { fsModuleCache: false, ...extra } });",
				"vitestConfig",
			),
	],
	[
		"a factory whose test settings a later spread replaces doesn't turn the cache off",
		"if (members.slice(at + 1).some(([s, e]) => plainKey(tokens, found, s, e) === null))",
		"if (false)",
		(lib) =>
			!lib.cacheOff(
				"export const vitestConfig = () => ({ test: { fsModuleCache: false }, ...extra });",
				"vitestConfig",
			),
	],
	[
		"a config's test settings keep the factory's only spread first",
		"return keeps && more.every(",
		"return true || more.every(",
		(lib) => !keeps(lib, '{ ...base, test: { include: ["x"] } }'),
	],
	[
		"a config's test settings past the factory's set only plain keys",
		"return literal(s + 3, e);",
		"return true;",
		(lib) => !keeps(lib, "{ ...base, test: { ...base.test, ...extra } }"),
	],
	[
		"each branch of a conditional keeps the factory's config",
		"return colon >= 0 && again(question + 1, colon) && again(colon + 1, to);",
		"return colon >= 0 && again(question + 1, colon);",
		(lib) => !keeps(lib, "flag ? base : { test: {} }"),
	],
	[
		"a name keeps the factory's config only as a const the file binds once",
		'if (sites.length !== 1 || site === undefined || !isName(tokens[site - 1], "const"))',
		"if (site === undefined)",
		(lib) =>
			!lib.keepsFactory(
				'import { vitestConfig } from "./s.ts";\nlet base = vitestConfig();\nbase = {};\nexport default base;',
				"default",
				(local) => local === "vitestConfig",
				() => false,
			),
	],
	[
		"the global object's constructor by a plain or template key is a built-in constructor",
		'if (isPunct(name, "]")) {',
		"if (false) {",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst p = globalThis["Object"][k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"a const bound to the global object's constructor by a key is one",
		'const keyed = isPunct(tokens[to], "]") && matchingOpener(tokens, to) === from + 1;',
		"const keyed = false;",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst O = globalThis["Object"];\nconst p = O[k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"a prototype of a value the file doesn't declare as a class may be a built-in's",
		"(builtin(k - 2) || owned || !ownClass(k - 2))",
		"(builtin(k - 2) || owned)",
		(lib) => whys(lib, "export function set(C) {\n\tC.prototype.execArgv = [];\n}") === "unread",
	],
	[
		"the file's own class's prototype is its own",
		'if (isName(tokens[k - 1], "class") || isName(tokens[k - 1], "function")) return [token.value];',
		"",
		(lib) => whys(lib, "class Box {}\nBox.prototype.size = 1;") === "",
	],
	[
		"Reflect.get's value of a prototype key is that prototype",
		'else if (key !== "constructor") check(key, at, start, close);',
		'else if (key !== "constructor") {}',
		(lib) => whys(lib, 'Reflect.get(Object, "prototype").execArgv = [];') === "unread",
	],
	[
		"a descriptor of a prototype key hands the prototype on",
		'if (callee !== "Reflect.get") report(callee, at);',
		'if (callee !== "Reflect.get") {}',
		(lib) =>
			whys(lib, 'Object.getOwnPropertyDescriptor(Object, "prototype").value.execArgv = [];') ===
			"unread",
	],
	[
		"a built-in constructor's key a keyed call reads by a computed key",
		"if (builtinOwner && !(plain && words !== null)) {",
		"if (false) {",
		(lib) => whys(lib, "const p = Reflect.get(Object, key);\np.execArgv = [];") === "unread",
	],
	[
		"a built-in constructor's descriptors hand its prototype on",
		'if (callee === "Object.getOwnPropertyDescriptors" && first[0] === at && builtinOwner) {',
		"if (false) {",
		(lib) =>
			whys(
				lib,
				"const d = Object.getOwnPropertyDescriptors(Object);\nconst p = d[key].value;\np.execArgv = [];",
			) === "unread",
	],
	[
		"a global constructor's member by a computed key may be its prototype",
		'check("[computed]", owner, valueStart(end), end);',
		"",
		(lib) => whys(lib, 'const k = "proto" + "type";\nObject[k].execArgv = [];') === "unread",
	],
	[
		"a computed member's constructor is read past the parentheses and casts around it",
		"return open > 0 && endsValue(tokens, open - 1) ? -1 : valueWithin(tokens, open, k)[1];",
		"return -1;",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst p = (Object as any)[k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"a computed member's constructor is read through a non-null assertion",
		'while (isPunct(tokens[k], "!")) k--;',
		"",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst p = Object![k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"a name bound to a built-in constructor is one by a computed key",
		"return global || constructors.has(name.value);",
		"return global;",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst O = Object;\nconst p = O[k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"the global object's constructor is one by a computed key",
		'if (isPunct(name, "]") || memberDot(tokens, end - 1)) return builtin(end);',
		'if (isPunct(name, "]") || memberDot(tokens, end - 1)) return false;',
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst p = globalThis.Object[k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"the global object is read past the parentheses and casts around it",
		"const at = ownerOf(open - 1);",
		"const at = open - 1;",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst p = (globalThis as any)["Object"][k];\np.execArgv = [];',
			) === "unread",
	],
	[
		"a pattern's computed key of a built-in constructor is followed",
		"if (value >= 0 && constructorValue(value)) {",
		"if (false) {",
		(lib) =>
			whys(
				lib,
				'const k = ["proto", "type"].join("");\nconst { [k]: p } = Object;\np.execArgv = [];',
			) === "unread",
	],
	[
		"a member of a global constructor by a template key with a substitution is computed",
		'tokens[k + 1]?.type === "string" &&\n\t\t\t\twordAt(tokens, found, k + 1) !== null;',
		'tokens[k + 1]?.type === "string";',
		(lib) => whys(lib, `const k = "prototype";\nObject[\`\${k}\`].execArgv = [];`) === "unread",
	],
	[
		"a Node built-in's class is a built-in constructor by a computed key",
		"if (nodeClass(end)) return true;",
		"",
		(lib) =>
			whys(
				lib,
				'import { ChildProcess } from "node:child_process";\nconst k = "proto" + "type";\nChildProcess[k].spawn = function () {};',
			) === "unread",
	],
	[
		"a Node built-in's class is read as a member of a whole module's name",
		"if (memberDot(tokens, use.at - 1)) classes.at.add(use.at);",
		"if (memberDot(tokens, use.at - 1)) classes.at.add(-1);",
		(lib) =>
			whys(
				lib,
				'import * as cp from "node:child_process";\nconst k = "proto" + "type";\ncp.ChildProcess[k].spawn = function () {};',
			) === "unread",
	],
	[
		"a Node built-in's class is read by the name an import or a pattern binds it to",
		'else if (name?.type === "name") classes.names.add(name.value);',
		'else if (name?.type === "name") classes.names.add("");',
		(lib) =>
			whys(
				lib,
				'import { ChildProcess as Child } from "node:child_process";\nconst k = "proto" + "type";\nChild[k].spawn = function () {};',
			) === "unread",
	],
	[
		"a Node built-in's class is read by the name a declaration binds it to",
		"if (valueStart(to) === from && nodeClass(to)) classes.names.add(name.value);",
		"",
		(lib) =>
			whys(
				lib,
				'import { ChildProcess } from "node:child_process";\nconst Child = ChildProcess;\nconst k = ["proto", "type"].join("");\nconst p = Child[k];\np.spawn = function () {};',
			) === "unread",
	],
	[
		"a Node built-in's class's key a keyed call reads by a computed key, and its descriptors",
		"const builtinOwner = builtin(owner) || nodeClass(owner);",
		"const builtinOwner = builtin(owner);",
		(lib) =>
			whys(
				lib,
				'import { ChildProcess } from "node:child_process";\nconst p = Reflect.get(ChildProcess, key);\np.spawn = function () {};',
			) === "unread" &&
			whys(
				lib,
				'import { ChildProcess } from "node:child_process";\nconst all = Object.getOwnPropertyDescriptors(ChildProcess);\nconst p = all[key].value;\np.spawn = function () {};',
			) === "unread",
	],
	[
		"a Node built-in's class an exported value holds",
		"if (nodeClass(e) && valueStart(e) === s && (stored || !pattern)) return true;",
		"",
		(lib) =>
			whys(
				lib,
				'import { ChildProcess } from "node:child_process";\nexport default ChildProcess;',
			) === "unread",
	],
	[
		"a Node built-in's class an export clause hands on",
		"for (const [name, at] of exportedAt) if (!holders.has(name) && nodeClass(at)) report(name, at);",
		"",
		(lib) =>
			whys(lib, 'import { ChildProcess } from "node:child_process";\nexport { ChildProcess };') ===
			"unread",
	],
	[
		"a pattern's prototype key of a value that isn't the file's own class is followed",
		"const ownerOwn = value >= 0 && ownClass(value) && !builtin(value);",
		"const ownerOwn = !builtin(value);",
		(lib) =>
			whys(
				lib,
				"const O = flag ? Object : Array;\nconst { prototype } = O;\nprototype.execArgv = [];",
			) === "unread",
	],
	[
		"a class the file imports is its own past a type's mention of it",
		'if (isName(keyword, "class") || isName(keyword, "function") || imported(tokens, k)) {',
		"if (false) {",
		(lib) =>
			whys(
				lib,
				'import { Server } from "./s.ts";\nexport const s: Server | null = null;\nvi.spyOn(Server.prototype, "listen");',
			) === "",
	],
	[
		"a parameter of an imported class's name binds another value",
		"if (alone && !statementHead(tokens, open) && (arrow || body)) return true;",
		"",
		(lib) =>
			whys(
				lib,
				'import { Store } from "./s.ts";\nexport function f(Store) {\n\tStore.prototype.x = 1;\n}',
			) === "unread",
	],
	[
		"a class a const pattern of an awaited import binds is a class of its module",
		'const pattern = !isPunct(tokens[k + 1], ":") && rebinds(tokens, k) && importedPattern(k);',
		"const pattern = false;",
		(lib) =>
			whys(
				lib,
				'const { Verifier } = await import("./v.ts");\nVerifier.prototype.prepare = () => 1;',
			) === "",
	],
	[
		"a const pattern in a function's body or a block is read from its own brackets",
		"if (!bracket || blockAt(tokens, open)) break;",
		"if (!bracket) break;",
		(lib) =>
			whys(
				lib,
				'it("x", async () => {\n\tconst { Verifier } = await import("./v.ts");\n\tvi.spyOn(Verifier.prototype, "prepare");\n});',
			) === "",
	],
	[
		"an awaited Promise.all binds modules' exports only where every value is an import",
		"return all && argumentsOf(tokens, value + 4).args.every(([s, e]) => loads(s, e));",
		"return all;",
		(lib) =>
			whys(
				lib,
				'const [{ Registry }] = await Promise.all([import("./r.ts"), other()]);\nRegistry.prototype.x = 1;',
			) === "unread",
	],
	[
		"a Node built-in's class, of any module, is a built-in constructor",
		'if (!/^[A-Z]/.test(use.member ?? "")) continue;',
		'if (!LOADING_BUILTINS.has(use.module) || !/^[A-Z]/.test(use.member ?? "")) continue;',
		(lib) =>
			whys(
				lib,
				'import net from "node:net";\nconst p = net.Socket[["proto", "type"].join("")];\np.connect = connect;',
			) === "unread",
	],
	[
		"a keyed call reads the global object's one key",
		'if (!isPunct(before, "(") || !KEYED_CALLS.has(helperCall(tokens, open))) return false;',
		"return false;",
		(lib) => whys(lib, 'export const spy = vi.spyOn(globalThis, "fetch");') === "",
	],
	// Each index of a token list, kept for it, answers for that list and the place it is asked about.
	[
		"a token list's arguments are its own",
		"const read = ARGUMENTS.get(tokens) ?? new Map<number, Arguments>();",
		"const read = ((globalThis as any).firstArguments ??= new Map<number, Arguments>());",
		(lib) => {
			lib.scanModule('import("./a.ts");');
			return lib.scanModule('import("./b.ts" + name);').unplaced.length === 1;
		},
	],
	[
		"a call's arguments are its own",
		"const known = read.get(open);",
		"const [known] = read.values();",
		(lib) => lib.scanModule('import("./a.ts"); import("./b.ts" + name);').unplaced.length === 1,
	],
	[
		"a token list's names are its own",
		"const places = PLACES.get(tokens) ?? namesOf(tokens);",
		"const places = ((globalThis as any).firstNames ??= namesOf(tokens));",
		(lib) => {
			lib.bindingsOf("const a = 1;", "a");
			return lib.bindingsOf("let a = 1, b = 2;", "b")[0]?.at === 11;
		},
	],
	[
		"a name's places are its own",
		"return places.get(name) ?? [];",
		'return places.get("a") ?? [];',
		(lib) => lib.bindingsOf("let a = 1, b = 2;", "b")[0]?.at === 11,
	],
	[
		"a token list's braces are its own",
		"const { open, close } = BRACES.get(tokens) ?? bracesOf(tokens);",
		"const { open, close } = ((globalThis as any).firstBraces ??= bracesOf(tokens));",
		(lib) => {
			lib.scanModule('const a = "CI"; process.env[a] = "1";');
			return lib.scanModule(TWO_BLOCKS).unplaced.length === 1;
		},
	],
	[
		"the innermost braces around a token hold it",
		"open[at] = around.at(-1) ?? -1;",
		"open[at] = around[0] ?? -1;",
		(lib) => lib.scanModule(`{ ${TWO_BLOCKS} }`).unplaced.length === 1,
	],
	[
		"the first brace that closes a block ends it",
		"close[around.pop() ?? tokens.length] = at;",
		"close[around.pop() ?? tokens.length] = tokens.length;",
		(lib) => lib.scanModule(TWO_BLOCKS).unplaced.length === 1,
	],
];

// Whether a runner config whose default export returns `body` after binding base to the factory's
// config keeps that config whole, as `lib` reads it.
const keeps = (lib: Imports, body: string): boolean =>
	lib.keepsFactory(
		`import { vitestConfig } from "./s.ts";\nexport default function config() {\n\tconst base = vitestConfig();\n\treturn ${body};\n}`,
		"default",
		(local) => local === "vitestConfig",
		() => false,
	);

// The whys of what `lib` reads of `text` as a runner config that it can't place, joined by a space.
function settingWhys(lib: Imports, text: string): string {
	return lib
		.runnerSettings(text)
		.unplaced.map(({ why }) => why)
		.join(" ");
}

// The whys of the loading calls `lib` can't place in `text`, joined by a space.
function whys(lib: Imports, text: string): string {
	return lib
		.scanModule(text)
		.unplaced.map(({ why }) => why)
		.join(" ");
}

// The whys of `text`'s base, without the global object's own, import.meta's and a with statement's:
// Object.assign(globalThis, …) hands the global object on as well as writing a key,
// share(import.meta) hands import.meta on, and a with statement is refused of its own.
function baseWhys(lib: Imports, text: string): string {
	return lib
		.scanModule(text)
		.unplaced.filter(({ call }) => call !== "globalThis" && call !== "meta" && call !== "with")
		.map(({ why }) => why)
		.join(" ");
}

// The whys `lib` reports in `text` read as an ES module, joined by a space.
function esWhys(lib: Imports, text: string): string {
	return lib
		.scanModule(text, { esm: true })
		.unplaced.map(({ why }) => why)
		.join(" ");
}

// Whether `lib` reads every literal of `text` as `kind` and places every loading call there.
function placedBy(lib: Imports, text: string, kind: string): boolean {
	const scan = lib.scanModule(text);
	return scan.unplaced.length === 0 && scan.literals.every((literal) => literal.kind === kind);
}

describe("the scanner's rules", () => {
	// Each row loads a copy of the library of its own.
	it.each(SCANNER_RULES)(
		"mutation: without the rule that %s, its own fixture is lost",
		async (_rule, from, to, holds) => {
			expect(holds(imports)).toBe(true);
			const at = mutatedLibrary(copies, [{ file: "tools/verify/lib/imports.ts", from, to }]);
			const copy = (await import(at("tools/verify/lib/imports.ts"))) as Imports;
			expect(holds(copy)).toBe(false);
		},
	);
});
