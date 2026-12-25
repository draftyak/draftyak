// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a sample is module text with a template.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOCK_ALONE, scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A name in a type hands nothing on and binds nothing, wherever a type may stand: after a declared
// name, a pattern, a parameter, a function's parameters or a class's field, and as a type
// parameter's constraint or default. A value where the text only looks like such a place is read as
// any other.

let copies = "";
let oneReading: Scanner;
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
	oneReading = scannerCopy(copies, BLOCK_ALONE.from, BLOCK_ALONE.to);
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// Each name that is refused where it is handed on, with what binds it.
const NAMES = [
	["eval", ""],
	["Function", ""],
	["process", ""],
	["globalThis", ""],
	["cp", 'import * as cp from "node:child_process";\n'],
	["spawnSync", 'import { spawnSync } from "node:child_process";\n'],
	["run", 'import { execFileSync as run } from "node:child_process";\n'],
] as const;
const each = (...forms: readonly string[]): string[] =>
	forms.flatMap((form) => NAMES.map(([name, first]) => `${first}${form.replaceAll("NAME", name)}`));
const typed = (type: string, places: readonly string[]): string[] =>
	each(...places.map((place) => place.replaceAll("TYPE", type)));

const TYPES = [
	"NAME",
	"[a: NAME]",
	"{ a: 1; b?: [NAME] }",
	"Map<string, Set<NAME>>",
	"(x: [NAME]) => void",
	"{ a: 1 }[NAME]",
];
const DECLARED = [
	"export const x: TYPE = held;",
	"export const { a }: TYPE = held;",
	"export const f = ({ a }: TYPE = held) => a;",
];
const LATER = ["const a = 1, x: TYPE = held;", "const a = 1, { x }: TYPE = held;"];
const USING = ["using x: TYPE = held;"];
const RESULTS = [
	"export function f(): TYPE { return held; }",
	"export const f = (): TYPE => held;",
];
const FIELDS = [
	"export class K { x: TYPE = held; }",
	"export class K extends held { m() {} x: TYPE = held; }",
	"export interface I { a: TYPE; b: TYPE }",
];
const KEYED = ["export class K { [a]: TYPE = held; static [b]: TYPE = held; }"];
const GENERIC = ["export class K extends held<A> { x: TYPE = held; }"];
const MODIFIED = ["export class K { private static readonly x: TYPE = held; }"];
const HIDDEN = ["export class K { #x: TYPE = held; }"];
const MARKED = ["export class K { x!: TYPE; y?: TYPE = held; }"];
const CONSTRAINTS = ["export const f = <A extends TYPE>(a: A) => a;"];
const LISTED = ["export class K<A, B extends TYPE> {}"];
const VARIANT = [
	"export const f = <const A extends TYPE>(a: A) => a;",
	"export interface I<in out A extends TYPE> { a: A }",
];
const DEFAULTS = ["export class K<A extends any = TYPE> {}"];
const PLACES = [
	...[...DECLARED, ...LATER, ...USING, ...RESULTS, ...FIELDS, ...KEYED, ...GENERIC, ...MODIFIED],
	...[...HIDDEN, ...MARKED, ...CONSTRAINTS, ...LISTED, ...VARIANT, ...DEFAULTS],
];
// The members that reach a compiler or a prototype, named in a type.
const MEMBERS = [
	"let f: ({ Script }: any) => void;",
	"let f: ({ constructor: a }: any) => void;",
	'export const x: { a: 1 }["constructor"] = held;',
];
const PROTOTYPES = [
	"let f: new (x: { a: 1 }[K]) => void;",
	'export const x: { ["constructor"]: any } = held;',
	'export const x: Object["prototype"] = held;',
	"export const x: typeof Array.prototype.map = held;",
];

// Values where no type stands.
const OBJECTS = each(
	"held({ class: 1, a: { b: NAME } });",
	"export class K extends new { a: NAME } {}",
	"export class K { x: any = { a: [NAME] }; }",
	"export class K { m() { a: [NAME]; } }",
);
const HEADS = each("export class K extends { a: NAME } {}");
const TEMPLATES = each("export class K extends held`${() => { a: [NAME]; }}` {}");
const UNNAMED = each("export function f(): interface { a: NAME ?? 0 }");
const BRANCHES = each("export class K { x = a ? b : [NAME]; }");
const KEYED_BRANCHES = each(
	"export class K { x = a ? {}[b] : [NAME]; }",
	"export class K { x = a ? {}`b` : [NAME]; }",
	"export class K { x = a ? `${{}}` : [NAME]; }",
);
const CLASSES = each("held(a < class extends NAME {});");
const METHODS = each("held({ a: b < c, async extends(x = NAME) {}, d: 1 > (2) });");
const LABELS = each("let using: any, a: any;\nusing\nx: [a[NAME]] = [];");
const ENDED = each(
	"let x: asserts\nNAME ?? 0;",
	"let x: { a: 1 }\n[NAME];",
	"export const f = (x: [a: 1] = [NAME]) => x;",
);
// A built-in class a type names is no class of the file's own.
const BUILT_IN = [
	"let x: Date;\nexport const D = Date;",
	"let x: Date;\nexport default Date;",
	"let x: Date;\nDate[k] = 1;",
];
// A constant that holds a program's script, named in a type.
const SCRIPT = [
	"let x: typeof script;",
	"export const f = (x: [typeof script]) => x;",
	"export const f = <A extends typeof script>(x: A) => x;",
	"export interface I { a: typeof script }",
].map((form) =>
	[
		'import { execFileSync } from "node:child_process";',
		'import { fileURLToPath } from "node:url";',
		'const script = fileURLToPath(new URL("./b.mjs", import.meta.url));',
		form,
		"execFileSync(process.execPath, [script]);",
	].join("\n"),
);

const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, "a.mts", scanner).length > 0);

const REFUSED: readonly (readonly [string, readonly string[]])[] = [
	["in an object or below a label", [...OBJECTS, ...LABELS]],
	["in a class's head", [...HEADS, ...TEMPLATES, ...CLASSES]],
	["in a function that gives a type named interface", UNNAMED],
	["in a conditional in a class's field", [...BRANCHES, ...KEYED_BRANCHES]],
	["in a default of a method named extends", METHODS],
	["after a type's end", ENDED],
];

// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, and the texts passed that the copy refuses.
const inner = (...places: readonly (readonly string[])[]): string[] =>
	typed("[a: NAME]", places.flat());
const FIELD_COLON =
	"return startsStatement(tokens, first) && classOpens(tokens, openerBefore(tokens, colon));";
const LATER_COLON = "if (listed && typedLater(tokens, first) !== undefined) return true;";
const LEADS = 'return isPunct(tokens[first - 1], "<") || isPunct(tokens[first - 1], ",");';
const OPENS = "return (typed || endsValue(tokens, open - 1)) && headedByClass(tokens, open);";
const RULES: readonly (readonly [string, string, string, readonly string[], readonly string[]])[] =
	[
		[
			"a name in a type is no value",
			"if (!wide && annotation(tokens, at)) return true;",
			"",
			[],
			inner(PLACES).filter((text) => text.includes("import")),
		],
		[
			"a type before an = is no write",
			"if (annotation(tokens, k) || ownBlock(tokens, k) !== null) continue;",
			"if (ownBlock(tokens, k) !== null) continue;",
			[],
			typed("NAME", DECLARED).filter((text) => !text.includes("import")),
		],
		[
			"a member named in a type is none of a value's",
			"if (token === undefined || annotation(tokens, at)) return null;",
			"if (token === undefined) return null;",
			[],
			MEMBERS,
		],
		[
			"a prototype named in a type is no use of it",
			"\t\tif (annotation(tokens, k)) continue;\n",
			"",
			[],
			PROTOTYPES,
		],
		["a name in a type binds nothing", "\t\t\t!annotation(tokens, k) &&\n", "", BUILT_IN, []],
		[
			"nor does it bind a script's constant again",
			"!annotation(tokens, k) &&\n\t\trebinds(tokens, k)",
			"rebinds(tokens, k)",
			[],
			SCRIPT,
		],
		[
			"a type goes on to its end",
			"const end = Math.max(endOfType(tokens, from), from);",
			"const end = from + 1;",
			[],
			inner(PLACES),
		],
		[
			"not every : starts a type",
			'if (isPunct(token, ":") && typeColon(tokens, k)) mark(k + 1);',
			'if (isPunct(token, ":")) mark(k + 1);',
			[...OBJECTS, ...HEADS, ...TEMPLATES, ...UNNAMED, ...BRANCHES, ...KEYED_BRANCHES],
			[],
		],
		[
			"a function's : does",
			"if (returnLists(tokens).has(colon - 1) || annotated(tokens, colon)) return true;",
			"if (annotated(tokens, colon)) return true;",
			[],
			inner(RESULTS),
		],
		[
			"a declared name's and a parameter's : does",
			"if (returnLists(tokens).has(colon - 1) || annotated(tokens, colon)) return true;",
			"if (returnLists(tokens).has(colon - 1)) return true;",
			[],
			inner(DECLARED),
		],
		["a later declarator's : does", LATER_COLON, "", [], inner(LATER, USING)],
		[
			"such a declarator may be a pattern",
			"let first = closes ? matchingOpener(tokens, last) : last;",
			"let first = last;",
			[],
			inner(LATER.slice(1), KEYED),
		],
		[
			"a using may bind the first",
			'const listed = isPunct(tokens[first - 1], ",") || tokens[first]?.line === false;',
			'const listed = isPunct(tokens[first - 1], ",");',
			[],
			inner(USING),
		],
		[
			"a using stands on its name's line",
			LATER_COLON,
			"if (typedLater(tokens, first) !== undefined) return true;",
			LABELS,
			[],
		],
		[
			"a field's : does",
			FIELD_COLON,
			"return false;",
			[],
			inner(FIELDS, KEYED, GENERIC, MODIFIED, HIDDEN, MARKED),
		],
		[
			"a field stands in a class's body",
			FIELD_COLON,
			"return startsStatement(tokens, first);",
			[...OBJECTS, ...HEADS, ...TEMPLATES, ...UNNAMED],
			[],
		],
		[
			"a field starts a member",
			FIELD_COLON,
			"return classOpens(tokens, openerBefore(tokens, colon));",
			BRANCHES,
			[],
		],
		[
			"a key in brackets may go on with a value",
			'if (tokens[last]?.type !== "name" && isPunct(tokens[first - 1], "}")) return false;',
			"",
			KEYED_BRANCHES,
			[],
		],
		[
			"a field may have modifiers",
			'while (MEMBER_MODIFIERS.has(tokens[first - 1]?.value ?? "")) first--;\n\treturn startsStatement',
			"return startsStatement",
			[],
			inner(MODIFIED),
		],
		[
			"a field may be private",
			'if (isPunct(tokens[first - 1], "#")) first--;\n\twhile (MEMBER_MODIFIERS',
			"while (MEMBER_MODIFIERS",
			[],
			inner(HIDDEN),
		],
		[
			"a field may have a ! or a ?",
			"const last = marked ? colon - 2 : colon - 1;",
			"const last = colon - 1;",
			[],
			inner(MARKED),
		],
		[
			"a class's head may end in type arguments",
			OPENS,
			"return endsValue(tokens, open - 1) && headedByClass(tokens, open);",
			[],
			inner(GENERIC),
		],
		[
			"an object in a class's head is no body",
			OPENS,
			"return headedByClass(tokens, open);",
			HEADS,
			[],
		],
		[
			"an arrow's body in a class's head isn't the class's",
			'const typed = isPunct(tokens[open - 1], ">") && !isPunct(tokens[open - 2], "=");',
			'const typed = isPunct(tokens[open - 1], ">");',
			TEMPLATES,
			[],
		],
		[
			"an interface has a name",
			'\t\telse if (isName(tokens[at], "interface")) return false;\n',
			"",
			UNNAMED,
			[],
		],
		[
			"a type parameter's extends leads one",
			LEADS,
			"return false;",
			[],
			inner(CONSTRAINTS, LISTED),
		],
		["a class's own extends doesn't", LEADS, "return true;", HEADS, []],
		["nor does that of a class without a name", 'isName(name, "class") || ', "", CLASSES, []],
		[
			"nor a method's name",
			" || MEMBER_MODIFIERS.has(name.value))\n\t\treturn false;\n\tlet first",
			")\n\t\treturn false;\n\tlet first",
			METHODS,
			[],
		],
		[
			"a type parameter may have modifiers",
			'while (["const", "in", "out"].some((word) => isName(tokens[first - 1], word))) first--;',
			"",
			[],
			inner(VARIANT),
		],
		[
			"a type parameter may have a default",
			'if (isPunct(tokens[end], "=")) mark(end + 1);',
			"",
			[],
			inner(DEFAULTS),
		],
	];

describe("a name in a type", () => {
	it.each(TYPES)("passes in %s", (type) => {
		expect(refusedOf(typed(type, PLACES))).toEqual([]);
	});

	it("passes as a member that reaches a compiler or a prototype", () => {
		expect(refusedOf([...MEMBERS, ...PROTOTYPES])).toEqual([]);
	});

	it("passes beside a program's script it names", () => {
		expect(refusedOf(SCRIPT)).toEqual([]);
	});

	it("leaves a built-in class the real one", () => {
		expect(refusedOf(BUILT_IN)).toEqual(BUILT_IN);
	});
});

describe("a value where no type stands", () => {
	it.each(REFUSED)("is refused %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual(texts);
	});
});

describe("mutations: each rule taken out lets a value through or refuses a type", () => {
	it.each(RULES)("%s", (_label, from, to, missed, over) => {
		const copy = scannerCopy(copies, from, to, BLOCK_ALONE);
		expect(refusedOf(missed)).toEqual(missed);
		expect(refusedOf(missed, oneReading)).toEqual(missed);
		expect(refusedOf(missed, copy)).toEqual([]);
		expect(refusedOf(over)).toEqual([]);
		expect(refusedOf(over, copy)).toEqual(over);
	});
});
