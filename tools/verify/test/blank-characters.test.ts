// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the samples are module text with templates.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { gateRefusals } from "./gate-run.ts";
import { scannerCopy } from "./module-check.ts";
import type { TempRepo } from "./temp-repo.ts";

// U+0085 and U+200B, which tsc and Vite's parser read as blanks, though JavaScript's \s holds
// neither. Nobody sees one that stands between a word and what it loads.
type Imports = typeof imports;
const BLANKS = ["\u0085", "\u200b"];

const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The kinds of module a form is written in, and the form, with ~ for the blank and @ for the file it
// loads.
type Form = readonly [string, string];

// A word, then the blank.
const WORDS: readonly Form[] = [
	["ts mts tsx js", 'import~"@";\n'],
	["ts mts tsx js", 'await import~("@");\nexport {};\n'],
	["ts", 'import { a } from~"@";\nexport const b = a;\n'],
	["ts", 'import~{ a }~from~"@";\nexport const b = a;\n'],
	["ts", 'export~*~from "@";\n'],
	["ts", 'export { a } from~"@";\n'],
	["ts", '~import "@";\n'],
	["ts", 'await~import("@");\nexport {};\n'],
	["ts", 'export function f() {\n\treturn~import("@");\n}\nawait f();\n'],
	["cts", 'require~("@");\n'],
	["cts", 'const a =~require("@");\nexport = a;\n'],
	[
		"ts",
		'import { createRequire } from "node:module";\nconst r = createRequire~(import.meta.url);\nr("@");\n',
	],
	[
		"ts",
		'import { createRequire } from "node:module";\nconst r = createRequire(import.meta.url);\nr~("@");\n',
	],
];
// Beside a call's marks, or in a thread's start.
const MARKS: readonly Form[] = [
	["ts", 'await import(~"@");\nexport {};\n'],
	["ts", 'await import("@"~);\nexport {};\n'],
	[
		"ts",
		'import { Worker } from "node:worker_threads";\nnew Worker~(new URL("@", import.meta.url));\n',
	],
	[
		"ts",
		'import { Worker } from "node:worker_threads";\nnew~Worker(new URL("@", import.meta.url));\n',
	],
];
// What tsc's JSDoc reader takes for a tag, an import type and a line's margin.
const TAGS: readonly Form[] = [
	["js", '/**~@import { A } from "@" */\nexport let a;\n'],
	["js", '/**\n *~@import { A } from "@"\n */\nexport let a;\n'],
	["js", '/** the~@import { A } from "@" */\nexport let a;\n'],
];
const IMPORT_TYPES: readonly Form[] = [
	["js", '/** @type {import~("@").A} */\nexport let a;\n'],
	["js", '/** @type {import(~"@").A} */\nexport let a;\n'],
	["js", '/** @typedef {import~("@").A} B */\nexport let a;\n'],
	["js", '/** @type {import(\n *~"@").A} */\nexport let a;\n'],
];
const MARGINS: readonly Form[] = [
	["js", '/** @type {import(\n~* "@").A} */\nexport let a;\n'],
	["js", '/** @type {import\n~* ("@").A} */\nexport let a;\n'],
];
const LOADS = [...WORDS, ...MARKS, ...TAGS, ...IMPORT_TYPES, ...MARGINS];

// Text that holds the blank, before a load.
const TEXTS: readonly Form[] = [
	["ts", 'export const s = "a~b";\nimport "@";\n'],
	["ts", 'export const s = `a~${1}~b`;\nimport "@";\n'],
	["ts", '// a~b\n/* c~d */\nimport "@";\n'],
	["ts", 'export const r = /a~b[~]/u;\nimport "@";\n'],
	["tsx jsx", 'export const v = <p title="a~b">a~b it\'s</p>;\nimport "@";\n'],
];
// A joiner is part of the name before it: tsc and Vite's parser read a call of another function.
const JOINED: readonly Form[] = [
	["ts tsx", 'export const v = import~("@");\n'],
	["js", '/** @type {import~("@").A} */\nexport let a;\n'],
];
const JOINERS = ["\u200c", "\u200d"];

interface Row {
	// The module and the file it loads, below their folder.
	readonly file: string;
	readonly target: string;
	readonly text: string;
}

// Each form in each of its kinds and with each blank, as a module of its own that loads a file of
// its own.
function rowsOf(forms: readonly Form[], blanks: readonly string[] = BLANKS): Row[] {
	return blanks
		.flatMap((blank) =>
			forms.flatMap(([kinds, form]) => kinds.split(" ").map((kind) => ({ blank, kind, form }))),
		)
		.map(({ blank, kind, form }, at) => {
			const name = String(at).padStart(2, "0");
			const target = `gen/${name}.${/\bcreateRequire\b|^cts$/.test(`${kind} ${form}`) ? "cjs" : "mjs"}`;
			const text = form.replaceAll("~", blank).replace('@"', `./${target}"`);
			return { file: `${name}.${kind}`, target, text };
		});
}

// Whether the scanner reads the row's load, with nothing it can't read.
function seen(lib: Imports, { file, target, text }: Row): boolean {
	const read = lib.scanModule(text, lib.moduleOptions(file));
	expect([text, read.open, read.unplaced]).toEqual([text, false, []]);
	return read.literals.some(({ kind, value }) => kind !== "other" && value === `./${target}`);
}

const dir = "packages/a/src";
const modules = (rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ file, text }) => [`${dir}/${file}`, text]));
const targets = (rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ target }) => [`${dir}/${target}`, ""]));

describe("the scanner on the two blanks \\s doesn't hold", () => {
	it("reads a load behind either as one behind a space", () => {
		for (const row of rowsOf(LOADS, [...BLANKS, " "])) {
			expect([row.file, row.text, seen(imports, row)]).toEqual([row.file, row.text, true]);
		}
	});

	it("reads on after a string, a template, a comment, a pattern or an element that holds either", () => {
		for (const row of rowsOf(TEXTS)) {
			expect([row.file, row.text, seen(imports, row)]).toEqual([row.file, row.text, true]);
		}
	});

	it("reads a joiner as part of a name", () => {
		for (const row of rowsOf(JOINED, JOINERS)) {
			expect([row.file, row.text, seen(imports, row)]).toEqual([row.file, row.text, false]);
		}
	});
});

describe("the gate on the two blanks \\s doesn't hold", () => {
	it("refuses a file git doesn't list that a load behind either reads", async () => {
		const rows = rowsOf(LOADS);
		expect(await gateRefusals(repos, modules(rows), targets(rows))).toEqual(
			rows.map(({ target }) => `${dir}/${target} (unlisted)`).sort(),
		);
	}, 120_000);

	it("passes a listed file's load behind either or after text that holds one, and a joiner in a name", async () => {
		const listed = rowsOf([...WORDS, ...TEXTS]);
		expect(await gateRefusals(repos, { ...modules(listed), ...targets(listed) })).toEqual([]);
		const joined = rowsOf(JOINED, JOINERS);
		expect(await gateRefusals(repos, modules(joined), targets(joined))).toEqual([]);
	}, 120_000);
});

// Each rule: its text in lib/imports.ts, what replaces it in a copy, and the forms and blanks the
// copy reads no load of.
const SPACE = "const space = /[\\s\\u0085\\u200b]/;";
const MARGIN = "(?:(?!${LINE_BREAK.source})${space.source})*";
const RULES: readonly (readonly [string, string, string, readonly Form[], readonly string[]])[] = [
	[
		"U+0085 is a blank",
		SPACE,
		"const space = /[\\s\\u200b]/;",
		[...WORDS, ...TAGS, ...IMPORT_TYPES, ...MARGINS],
		BLANKS.slice(0, 1),
	],
	[
		"U+200B is a blank",
		SPACE,
		"const space = /[\\s\\u0085]/;",
		[...WORDS, ...TAGS, ...IMPORT_TYPES, ...MARGINS],
		BLANKS.slice(1),
	],
	[
		"either may stand before a JSDoc tag",
		"(?<=${space.source}|[*{])",
		"(?<=[\\\\s*{])",
		TAGS,
		BLANKS,
	],
	[
		"either may stand in a JSDoc import type",
		"import${space.source}*\\\\(${space.source}*",
		"import\\\\s*\\\\(\\\\s*",
		IMPORT_TYPES,
		BLANKS,
	],
	["either may stand in a JSDoc line's margin", MARGIN, "[ \\\\t]*", MARGINS, BLANKS],
];

describe("mutations: a blank taken out of a rule hides the loads behind it", () => {
	it.each(RULES)(
		"%s",
		(_rule, from, to, forms, blanks) => {
			const copy = scannerCopy(copies, from, to);
			for (const row of rowsOf(forms, blanks)) {
				expect([row.text, seen(imports, row)]).toEqual([row.text, true]);
				expect([row.text, seen(copy, row)]).toEqual([row.text, false]);
			}
		},
		60_000,
	);
});
