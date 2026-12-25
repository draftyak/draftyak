import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOCK_ALONE, scannerCopy } from "./module-check.ts";
import { refusals, type Scanner } from "./scan-check.ts";

// A name that is only read, handed on where the text around it looks like a declaration, a pattern, a
// parameter or an import clause: below a line that ends in a word or a mark, in a default, a computed
// key or a class's head, before a block, or in brackets before a name from. Read as bound there, it
// would hide the use.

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

const WORDS = each(
	...["const", "let", "var", "function", "class", "as"].map(
		(word) => `const o: any = {};\nvoid o.${word}\nNAME ?? 0;`,
	),
	"const as = 1;\nvoid as\nNAME ?? 0;",
);
const MARKS = each("let n = 1;\nn++\nNAME ?? 0;", "let n = 1;\nn--\nNAME ?? 0;");
const DEFAULTS = each(
	"const [a = [NAME]] = [];",
	"const { a = [NAME] } = {} as any;",
	"let a: any;\n[a = [NAME]] = [];",
	"export const f = (a = [NAME]) => a;",
	"export const f = (a = { f: NAME }) => a;",
	"export const f = (a = (NAME)) => a;",
	"export const f = (a = held(NAME)) => a;",
	"export const f = ({ a = [NAME] }) => a;",
	"export function f(a = [NAME]) {}",
);
const KEYS = each(
	"let a: any = {};\n[a[NAME]] = [1];",
	"let a: any;\n({ [NAME]: a } = {} as any);",
);
const BLOCKS = each("held(NAME)\n{\n}", "held(1, NAME)\n{\n\tvoid 0;\n}");
const AWAITED = each("for await ([NAME] of [[1]] as any[]) { held(NAME); }");
const HEADS = each(
	"export class K extends held(NAME) {}",
	"export class K extends held(Object, NAME) {}",
	"export class K extends (NAME) {}",
);
const CLAUSES = each(
	"let x: any;\nx = { NAME }\nfrom(x);",
	"let x: any;\nx = [NAME]\nfrom(x);",
	"let x: any;\nx = [NAME]\nfrom;",
);
const NAMED = each("let x: any;\nx = NAME\nfrom();", "let x: any = NAME\nfrom;");
const BRANCHES = each(
	"switch (1) { case held(NAME): function g() {} }",
	"switch (1) { case held(NAME): class G {} }",
	"void (1 ? held(NAME) : class {});",
	"void (1 ? held(NAME) : function () {});",
);

// A parameter whose function has its body's { on the line below, which a reader that trusts another
// binding of the name, or that follows a renamed loader, must not miss.
const BELOW = {
	constant: [
		'const K = "SAFE_NAME";\nfunction f(K: any)\n{\n\tprocess.env[K] = "x";\n}\nf("NODE_OPTIONS");\n',
		'const K = "SAFE_NAME";\nclass A { static m(K: any)\n\t{\n\t\tprocess.env[K] = "x";\n\t}\n}\nA.m("NODE_OPTIONS");\n',
	],
	program: [
		'import { execFileSync } from "node:child_process";\nconst P = "git";\nfunction f(P: any)\n{\n\texecFileSync(P, ["status"]);\n}\nf("sh");\n',
	],
	classes: [
		'class Base {}\nfunction f({ Base }: any)\n{\n\tBase.prototype.cwd = "x";\n}\nf({ Base: Object });\n',
	],
	base: [
		'const { createRequire } = require("node:module");\nfunction f(__filename)\n{\n\treturn createRequire(__filename)("./x.cjs");\n}\nf("/y/z.cjs");\n',
	],
	thread: [
		"export function f({ Worker: Start }: any)\n{\n\treturn new Start(process.argv[2]);\n}\n",
	],
	runner: ['export function f({ import: load }: any)\n{\n\treturn load("./gen/x.mjs");\n}\n'],
};

// Types of a parameter or a declared name, which hand nothing on.
const MEMBERS = [
	"export const f = (o: { worker: Worker }) => o;\n",
	"export const f = (o: { a: 1; worker?: Worker; b: 2 }) => o;\n",
	"export const f = (o: { a: { worker: Worker } }) => o;\n",
	"export function f(o: { a: Function }): void {}\n",
	"export let held: { worker: Worker };\n",
];
const MODIFIED = [
	"export class K { constructor(private readonly worker: Worker) {} }\n",
	"export const f = (o: { readonly worker: Worker }) => o;\n",
];
const VALUES = [
	"held({ worker: Worker });\n",
	"held(a ? b : { worker: Worker });\n",
	"switch (a) { default: { held: Worker } }\n",
];
// Names bound in every one of these places.
const BOUND = [
	'import run\nfrom "./b.ts";\nexport const x = [run];\n',
	'import type run, { type cp } from "./b.ts";\nexport type T = [run, cp];\n',
	'import a, { b as run } from "./b.ts";\nexport const x = [a, run];\n',
	'import a, * as run from "./b.ts";\nexport const x = [a, run];\n',
	"export const f = (spawnSync: any, { a: { cp } }: any, [run]: any) => [spawnSync, cp, run];\n",
	"export const f = ({ [key]: cp, ...run }: any) => [cp, run];\n",
	"let n = 0;\nn++\nlet cp = 1;\nexport const x = [cp, n];\n",
];

const fileOf = (text: string): string => (text.includes("require(") ? "a.cjs" : "a.mts");
const refusedOf = (texts: readonly string[], scanner?: Scanner): string[] =>
	texts.filter((text) => refusals(text, fileOf(text), scanner).length > 0);

const REFUSED: readonly (readonly [string, readonly string[]])[] = [
	["below a line that ends in a word or a mark", [...WORDS, ...MARKS]],
	["in a default or a computed key", [...DEFAULTS, ...KEYS]],
	["before a block or in a class's head", [...BLOCKS, ...AWAITED, ...HEADS]],
	["before a name from", [...CLAUSES, ...NAMED]],
	["before another branch's function or class", BRANCHES],
	["in an object that is no type", VALUES],
	["where a parameter of that name has its body a line below", Object.values(BELOW).flat()],
];
const PASSED: readonly (readonly [string, readonly string[]])[] = [
	["a type of a parameter or a declared name", [...MEMBERS, ...MODIFIED]],
	["a name bound there", BOUND],
];

// The readers that must miss no binding: the text of each that asks for every one.
const WIDE: readonly (readonly [string, string, readonly string[]])[] = [
	[
		"a constant's reader",
		"\t\t(rebinds(tokens, k, true) ||\n\t\t\twrittenPast(tokens, k) ||\n",
		BELOW.constant,
	],
	[
		"a program's reader",
		"(rebinds(tokens, k, true) || writtenPast(tokens, k) || imported(tokens, k))))",
		BELOW.program,
	],
	["a prototype's reader", "return pattern && placed && rebinds(tokens, k, true)", BELOW.classes],
	["a require's base", '"__filename" && (rebinds(tokens, k, true)', BELOW.base],
	["a renamed thread start", "rebinds(tokens, k + 2, true);", BELOW.thread],
];
// The names a reader follows from their import; what binds the others is own-names' to show.
const bound = (text: string): boolean => /spawnSync|as run/.test(text);
// Each rule: its text in lib/imports.ts and what replaces it in a copy, the texts refused that the
// copy passes, and the texts passed that the copy refuses.
const HEADED =
	"return tokens[close + 1]?.line !== true && !looped && !classBody(tokens, close + 1);";
const RULES: readonly (readonly [string, string, string, readonly string[], readonly string[]])[] =
	[
		[
			"a word that declares stands on the name's line",
			"const above = !wide && tokens[at]?.line === true;",
			"const above = false;",
			WORDS.filter(bound),
			[],
		],
		[
			"a mark that ends the line above updates what stands before it",
			"const updated = updates(tokens, at - 1);",
			'const updated = isPunct(before, "++") || isPunct(before, "--");',
			MARKS.filter(bound),
			[],
		],
		[
			"a name in a default or a key binds nothing",
			"if (!wide && !placedIn(tokens, open, inner)) return false;",
			"",
			[...DEFAULTS, ...KEYS].filter(bound),
			[],
		],
		[
			"a block below a call is no body",
			HEADED,
			"return !looped && !classBody(tokens, close + 1);",
			BLOCKS,
			[],
		],
		[
			"a class's body is no call's",
			HEADED,
			"return tokens[close + 1]?.line !== true && !looped;",
			HEADS,
			[],
		],
		[
			"an import clause starts with import",
			"if (isName(tokens[close + 1], FROM) && isName(tokens[clause], IMPORT)) return true;",
			"if (isName(tokens[close + 1], FROM)) return true;",
			CLAUSES.filter(bound),
			[],
		],
		[
			"a from ends an import clause's name alone",
			'((led("as") || led("type")) && isName(tokens[at + 1], FROM))',
			"isName(tokens[at + 1], FROM)",
			NAMED.filter(bound),
			[],
		],
		[
			"a member's type in a parameter's object type is a type",
			"const end = Math.max(endOfType(tokens, from), from);",
			"const end = from + 1;",
			[],
			[...MEMBERS, ...MODIFIED.slice(1)],
		],
		[
			"a member's value in any other object isn't",
			'if (isPunct(token, ":") && typeColon(tokens, k)) mark(k + 1);',
			'if (isPunct(token, ":")) mark(k + 1);',
			VALUES,
			[],
		],
		[
			"a parameter's modifier stands before its name",
			'while (tokens[first - 1]?.type === "name" && MODIFIERS.has(tokens[first - 1]?.value ?? ""))',
			"while (false)",
			[],
			MODIFIED.slice(0, 1),
		],
		[
			"a module runner's key misses no parameter",
			'const led = isPunct(tokens[close + 1], "{") || arrowAt(tokens, close + 1);',
			"const led = headed(tokens, outer) || arrowAt(tokens, close + 1);",
			BELOW.runner,
			[],
		],
		...WIDE.map(
			([label, from, texts]) =>
				[`${label} misses no parameter`, from, from.replace(", true)", ")"), texts, []] as const,
		),
	];

describe("a name that is only read", () => {
	it.each(REFUSED)("is refused %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual(texts);
	});

	it.each(PASSED)("passes for %s", (_label, texts) => {
		expect(refusedOf(texts)).toEqual([]);
	});
});

describe("mutations: each rule taken out lets the uses it refuses through", () => {
	it.each(RULES)("%s", (_label, from, to, missed, over) => {
		const copy = scannerCopy(copies, from, to, BLOCK_ALONE);
		expect(refusedOf(missed)).toEqual(missed);
		expect(refusedOf(missed, oneReading)).toEqual(missed);
		expect(refusedOf(missed, copy)).toEqual([]);
		expect(refusedOf(over)).toEqual([]);
		expect(refusedOf(over, copy)).toEqual(over);
	});
});
