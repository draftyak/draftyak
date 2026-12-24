import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as imports from "../lib/imports.ts";
import { gateRefusals } from "./gate-run.ts";
import { scannerCopy } from "./module-check.ts";
import { COMPARISON, comparisonWithout, type TempRepo } from "./temp-repo.ts";

// A < in a .jsx or .tsx module: one that starts an element, one that compares, shifts or opens a
// type parameter list, and one that the token before it or the words after it leave open. A module
// that the two readings read differently is left open, and so is one with an element the scanner
// can't read.
type Imports = typeof imports;

const repos: TempRepo[] = [];
afterEach(() => {
	for (const repo of repos.splice(0)) repo.remove();
});

let copies = "";
beforeAll(() => {
	copies = mkdtempSync(path.join(tmpdir(), "draftyak-copies-"));
});
afterAll(() => rmSync(copies, { recursive: true, force: true, maxRetries: 5 }));

// The kinds of module a form is written in; the form, with @load for the import() that loads a file;
// and how the scanner reads it: open, with the load seen, or clean, with none.
type Reading = "open" | "seen" | "clean";
type Form = readonly [string, string, Reading];

// Vite's parser or tsc's reads the @load of each form as code, up to the ordinary ones below.
const LETS = "let a = 1, x = 1;\n";
const MORE = "let a = 1, x = 1, n = 2;\n";
const compared = (before: string, lets = LETS): string =>
	`${lets}export const v = ${before} <a> @load </a>/.lastIndex;\n`;

const SHIFTED: readonly Form[] = [
	["tsx jsx", `${LETS}export const v = x <<a> @load </a>/.lastIndex;\n`, "seen"],
	["tsx jsx", `${MORE}export const v = x << a > @load </a>/.lastIndex;\n`, "seen"],
];
const SHIFTED_ELEMENT: readonly Form[] = [
	["tsx jsx", "let x = 1;\nexport const v = x <<<a>'{@load}</a>;\n", "seen"],
];
const COMPARED_ELEMENT: readonly Form[] = [
	["tsx jsx", "let x = 1;\nexport const v = x < <a>'{@load}</a>;\n", "seen"],
];

const GAPPED: readonly Form[] = [
	["tsx jsx", "< b></b>; @load;\nexport {};\n", "seen"],
	["tsx jsx", "if (< a></a>) @load;\nexport {};\n", "seen"],
	["tsx jsx", "export const v = < a>'{@load}</a>;\n", "seen"],
	["tsx jsx", "export const v = < >'{@load}</>;\n", "seen"],
	["tsx jsx", "export const v = </**/a>'{@load}</a>;\n", "seen"],
	["tsx jsx", "export const v = <\n\ta>'{@load}</a>;\n", "seen"],
	["tsx jsx", "export const v = < // a\n\ta>'{@load}</a>;\n", "seen"],
];
const ESCAPED: readonly Form[] = [
	["tsx jsx", 'const a = "i";\nexport const v = <\\u0061>\'{@load}</\\u0061>;\n', "open"],
	["tsx", 'const a = 1;\nexport const v = <\\u0061 extends b="\\" / >; @load;\n', "open"],
	["tsx", 'const a = 1;\nexport const v = <\\u0061 extends b="\\">{@load}</\\u0061>;\n', "open"],
];
const ESCAPED_NEST: readonly Form[] = [
	["tsx jsx", "const a = \"i\";\nexport const v = <\\u0061><b/>'{@load}'</\\u0061>;\n", "open"],
];
const NAMED: readonly Form[] = [
	["tsx jsx", "export const v = <a>'{@load}</a>;\n", "seen"],
	["tsx jsx", "export const v = <a b=\"'\">'{@load}</a>;\n", "seen"],
	["tsx jsx", "export const v = <a /* ' */ b={@load} // '\n/>;\n", "seen"],
];

const AFTER_VALUE: readonly Form[] = [
	["tsx jsx", compared("{}"), "open"],
	["tsx jsx", compared("function () {}"), "open"],
	["tsx jsx", compared("class {}"), "open"],
	["tsx", compared("x as {}"), "open"],
	["tsx", compared("x as Array<number>"), "open"],
	["tsx", compared("x satisfies Partial<number>"), "open"],
	["tsx", compared("x as void"), "open"],
	["tsx", compared("{}!"), "open"],
];
const COMPARED: readonly Form[] = [
	["tsx jsx", compared("({})", MORE), "seen"],
	["tsx jsx", compared("x", MORE), "seen"],
	["tsx jsx", compared("x++", MORE), "seen"],
	["tsx", compared("x!", MORE), "seen"],
];
const FOR_HEAD: readonly Form[] = [
	["tsx jsx", `${LETS}var of = 2;\nfor (var z = of <a> @load </a>/.lastIndex; ;) break;\n`, "open"],
	["tsx jsx", `${LETS}var of = 2;\nfor (var z of [of <a> @load </a>/.lastIndex]) ;\n`, "open"],
];
const IN_FOR_HEAD: readonly Form[] = [
	["tsx jsx", "for (const z of [<a>'{@load}</a>]) ;\n", "seen"],
];
const SPREAD: readonly Form[] = [
	["tsx jsx", "export const v = [...typeof <a>'{@load}</a>];\n", "seen"],
	["tsx jsx", "export const v = [...[await <a>'{@load}</a>]].length;\n", "open"],
];

const LINE_START: readonly Form[] = [
	["tsx jsx", "let q\n<a>'{@load}</a>;\nexport {};\n", "open"],
	["tsx jsx", 'import "node:fs"\n<a>\'{@load}</a>;\n', "open"],
	["tsx jsx", 'export * from "node:fs"\n<a>\'{@load}</a>;\n', "open"],
	["tsx", "type Q = number\n<a>'{@load}</a>;\nexport {};\n", "open"],
	["tsx", "let q: number\n<a>'{@load}</a>;\nexport {};\n", "open"],
	["tsx jsx", "let q /*\n*/ <a>'{@load}</a>;\nexport {};\n", "open"],
];
const STATEMENT_START: readonly Form[] = [
	["tsx jsx", "do ; while (0) <a>'{@load}</a>;\nexport {};\n", "seen"],
	["tsx jsx", "let q;\n<a>'{@load}</a>;\nexport {};\n", "seen"],
];

// A type parameter list, then the load, then a pattern that would close an element of its name.
const listed = (type: string, name = "a"): string =>
	`let x = 1;\nexport ${type};\n@load;\nexport const v = x </${name}>/.lastIndex;\n`;
const LIST: readonly Form[] = [["tsx", listed("type F = <a>(q: a) => void"), "open"]];
const CONST_LIST: readonly Form[] = [
	["tsx", listed("type F = <const a>(q: a) => void", "const"), "open"],
	["tsx", listed("type F = new <const a>(q: a) => a", "const"), "open"],
	["tsx", listed("type F = 1 extends <const a>(q: a) => void ? 1 : 2", "const"), "open"],
	["tsx", listed("type F = { new <const a>(q: a): a }", "const"), "open"],
	["tsx", listed("const g = function* <const a>(q: a) {}", "const"), "open"],
	["tsx", listed("const g = class { delete<const a>(q: a) {} }", "const"), "open"],
];
const GAPPED_LIST: readonly Form[] = [
	["tsx", listed("type F = <a /**/>(q: a) => void"), "open"],
	["tsx", listed("type F = <a // b\n>(q: a) => void"), "open"],
	["tsx", listed("type F = <a> /**/ (q: a) => void"), "open"],
	["tsx", listed("type F = { <a /**/>(q: a): a }"), "open"],
	["tsx", listed("const g = { return<a /**/>(q: a) {} }"), "open"],
];
const EXTENDED_LIST: readonly Form[] = [
	["tsx", listed("type F = <a /**/ extends {}>(q: a) => void"), "open"],
	["tsx", listed("const g = <a /**/ extends {}>(q: a) => 1"), "open"],
];
const NAMED_LIST: readonly Form[] = [["tsx", listed("type F = <aé>(q: aé) => void", "aé"), "open"]];
// The other modifiers, which only tsc's parser takes here.
const MODIFIED_LIST: readonly Form[] = [
	...["in", "out", "public", "private", "protected", "readonly", "static", "abstract"],
	...["override", "declare", "async", "accessor"],
].map((word) => [
	"tsx",
	`export type F = <${word} a>(q: a) => void;\n@load;\nexport const v = "</${word}>";\n`,
	"open",
]);
const CHAINED: readonly Form[] = [
	[
		"tsx",
		"const o = { p: 1 };\nlet f = (q: unknown) => 1;\nexport const v = f?.<o.p>(@load) </o.p>/.lastIndex;\n",
		"seen",
	],
	[
		"tsx",
		"let f = (q: unknown) => 1;\nexport const v = f?.<typeof f>(@load) </typeof>/.lastIndex;\n",
		"seen",
	],
	[
		"tsx",
		"let f = (q: unknown) => 1;\nexport const v = f?.<a>(@load) </a>/.lastIndex;\ntype a = 1;\n",
		"seen",
	],
];

const EXTENDS_ATTRIBUTE: readonly Form[] = [
	["tsx", 'export const v = <a extends b="1">\'{@load}</a>;\n', "open"],
	["tsx", "export const v = <a extends b>('{@load})</a>;\n", "open"],
	["tsx", "export const v = <const a extends b>'{@load}</const>;\n", "open"],
];
const MODIFIER_ELEMENT: readonly Form[] = [
	["tsx", 'export const v = <const const a="1">\'{@load}</const>;\n', "open"],
	["tsx", 'export const v = <in a="\\" d={@load} e="\\"/>;\n', "open"],
	["tsx", 'export const v = !<const a="">\'{@load}</const>;\n', "open"],
	["tsx", 'export const v = 1 && <const a="">\'{@load}</const>;\n', "open"],
	["tsx", 'export const v = [] in <const b="\\">{@load}</const>;\n', "open"],
	["tsx", 'export const v = await <const b="\\">{@load}</const>;\n', "open"],
	["tsx", 'export const v = !<const b="\\">{@load}</const>;\n', "open"],
	["tsx", 'export const v = typeof <const b="\n">{@load}</const>;\n', "open"],
	["tsx", 'export const v = 1 + <const b="\\">{@load}</const>;\n', "open"],
	["tsx", 'export const v = !<const b="\\"/>; @load;\n', "open"],
];
const FRAGMENT: readonly Form[] = [["tsx", "export const v = <>,'{@load}</>;\n", "seen"]];

// An element an attribute named extends starts, whose own start tag the scanner stops in.
const ELEMENT_VALUE: readonly Form[] = [
	["tsx", 'export const v = <a extends b=<i/> c="\\" d={@load} e="\\"/>;\n', "open"],
];
const NAMESPACE: readonly Form[] = [
	["tsx", 'export const v = <a extends b : c="\\" d={@load} e="\\"/>;\n', "open"],
];
const ATTRIBUTE_ESCAPE: readonly Form[] = [
	["tsx", 'export const v = <a extends \\u0062="\\" d={@load} e="\\"/>;\n', "open"],
];
const GAPPED_END: readonly Form[] = [
	["tsx", 'export const v = <a extends b="\\" c={@load} d="\\"/ >;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" c={@load} d="\\"/ /**/>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" / >; @load;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" / /*"*/ >; @load;\n', "open"],
	["tsx", 'export const v = <a extends b="\n" / >; @load;\n', "open"],
	["tsx", 'export const v = <in b="\\" / >; @load;\n', "open"],
	["tsx", 'export const v = <a extends b extends c="\\" / >; @load;\n', "open"],
];
const NESTED: readonly Form[] = [
	["tsx", 'export const v = <a extends b="\\" c={<i<string>/>} d={@load} e="\\"/>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" c={<i>< /i>} d={@load} e="\\"/>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" c={<i . j/>} d={@load} e="\\"/>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\" c={<\\u0069/>} d={@load} e="\\"/>;\n', "open"],
];
const NESTED_SLASH: readonly Form[] = [
	["tsx", 'export const v = <a extends b="\\" c={{} / 2} d={@load} e="\\"/>;\n', "open"],
	[
		"tsx",
		'export const v = <a extends b="\\" c={(1 as Array<1> / 2)} d={@load} e="\\"/>;\n',
		"open",
	],
];
const NESTED_LINE: readonly Form[] = [
	[
		"tsx",
		'export const v = <a extends b="\\" c={() => { let y: string // \\\n/"\'/.test("") }} d={@load} e="\'"/>;\n',
		"open",
	],
];

// A <a>( whose element the scanner can't read to its end, though a closing tag of its name follows.
const UNFINISHED: readonly Form[] = [
	["tsx", "export const v = <a>('{@load}<i b=<b/>/>)</a>;\n", "open"],
	["tsx", "export const v = <a>('{@load}<i<string>/></a\u00a0>;\n", "open"],
];
const UNFINISHED_ESCAPE: readonly Form[] = [
	["tsx", 'const a = "i";\nexport const v = <a>(<\\u0061>\'{@load}</\\u0061>)</a>;\n', "open"],
];
const GAPPED_CLOSE: readonly Form[] = [
	["tsx", "export const v = <a>('{@load}< /**/ / a >;\n", "open"],
];
const COMMENT_CLOSE: readonly Form[] = [
	["tsx", "export const v = <a>('{@load}<//**/a>;\n", "open"],
];

// Two forms the parsers read apart: tsc takes </ from a <// and reads a string's escapes after a
// comment, and Vite's parser takes a comment and no escapes.
const COMMENT_CHILD: readonly Form[] = [
	["tsx jsx", 'export const v = <a><//**/a>`\nb c={@load} d="`"/></a>;\n', "open"],
];
const COMMENT_VALUE: readonly Form[] = [
	[
		"tsx",
		'export const v = <a b=/**/"\\" c=\'" d={@load} e="\' f="/>;\nexport const s = "/>";\n',
		"open",
	],
];
const COMMENT_VALUE_LIST: readonly Form[] = [
	["tsx", 'export const v = !<a extends b=/**/"\\"" c="\\" d={@load} e="\\"/>;\n', "open"],
];

// The blanks past ASCII, which end a name and stand before one as a space does.
const WIDE = ["\u0085", "\u00a0", "\u2003", "\u2028", "\u200b", "\ufeff"];
const WIDE_CLOSE: readonly Form[] = [
	...WIDE.map(
		(blank): Form => ["tsx", `export const v = <a extends b="\\">{@load}</a${blank}>;\n`, "open"],
	),
	["tsx", 'export const v = <a extends b>("{@load}</a\u00a0>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\"><i c="\\">{@load}</i\u00a0></a\u00a0>;\n', "open"],
];
const WIDE_ATTRIBUTE: readonly Form[] = [
	["tsx", 'export const v = <a\u0085extends="\\">{@load}</a>;\n', "seen"],
];
const WIDE_LIST: readonly Form[] = WIDE.map((blank) => [
	"tsx",
	`export type F = <a${blank}extends {}>(q: a) => void;\n@load;\nexport const v = "</a${blank}extends>";\n`,
	"open",
]);
const WIDE_GAP: readonly Form[] = [
	["tsx jsx", "export const v = <\u200ba>'{@load}</a\u0085>;\n", "seen"],
	["tsx jsx", "export const v = <\u0085a>'{@load}</\u200ba>;\n", "seen"],
	["tsx", 'export const v = <\u200ba extends b="\\">{@load}</a>;\n', "open"],
	["tsx", 'export const v = <a extends b="\\">{@load}</\u200ba>;\n', "open"],
];

// A prototype write one of the two readings hides.
const PROTOTYPE: readonly Form[] = [
	[
		"tsx jsx",
		'import { ChildProcess } from "node:child_process";\nlet a = 1;\nexport const v = {} <a> (ChildProcess.prototype.spawn = 1) </a>/.lastIndex;\n',
		"open",
	],
];

// Each class of form, whose first row the gate's test reads.
const CLASSES: readonly (readonly Form[])[] = [
	SHIFTED,
	SHIFTED_ELEMENT,
	COMPARED_ELEMENT,
	GAPPED,
	ESCAPED,
	ESCAPED_NEST,
	AFTER_VALUE,
	FOR_HEAD,
	SPREAD,
	LINE_START,
	LIST,
	CONST_LIST,
	GAPPED_LIST,
	EXTENDED_LIST,
	NAMED_LIST,
	MODIFIED_LIST,
	CHAINED,
	EXTENDS_ATTRIBUTE,
	MODIFIER_ELEMENT,
	FRAGMENT,
	ELEMENT_VALUE,
	NAMESPACE,
	ATTRIBUTE_ESCAPE,
	GAPPED_END,
	NESTED,
	NESTED_SLASH,
	NESTED_LINE,
	UNFINISHED,
	UNFINISHED_ESCAPE,
	GAPPED_CLOSE,
	COMMENT_CLOSE,
	COMMENT_CHILD,
	COMMENT_VALUE,
	COMMENT_VALUE_LIST,
	WIDE_CLOSE,
	WIDE_ATTRIBUTE,
	WIDE_LIST,
	WIDE_GAP,
	NAMED,
	COMPARED,
	IN_FOR_HEAD,
	STATEMENT_START,
];

// Ordinary modules, each with one reading.
const BOTH_ORDINARY: readonly Form[] = [
	["tsx jsx", 'export const v = (\n\t<a\n\t\thref="b"\n\t\ttitle="it\'s"\n\t/>\n);\n', "clean"],
	[
		"tsx jsx",
		'export const v = (\n\t<>\n\t\t<b>it\'s</b>\n\t\t{" "}\n\t\t<i>fine</i>\n\t</>\n);\n',
		"clean",
	],
	[
		"tsx jsx",
		'const SHIFT = 3;\nexport const FLAG = 1 << SHIFT;\nexport const MASK = (1 << SHIFT) - 1;\nexport const v = <b title="it\'s">{FLAG}</b>;\n',
		"clean",
	],
	[
		"tsx jsx",
		'export const style = { color: "red" };\nexport const v = <b style={{ color: "red" }}>it\'s</b>;\nexport function f() {\n\tif (style) {\n\t\treturn <i>it\'s</i>;\n\t}\n\treturn null;\n}\n',
		"clean",
	],
	[
		"tsx jsx",
		"export const v = () => <p>(optional)</p>;\nexport function V() {\n\treturn <b>(new) {1}</b>;\n}\n",
		"clean",
	],
];
const GAPPED_ORDINARY: readonly Form[] = [
	["tsx jsx", 'export const v = <a href="\\" / >;\nexport const w = <p>it\'s</p>;\n', "clean"],
	[
		"tsx jsx",
		'export const v = (\n\t<a\n\t\thref="b"\n\t\ttitle="it\'s"\n\t/ // the end\n\t>\n);\n',
		"clean",
	],
];
const JSX_ORDINARY: readonly Form[] = [
	[
		"jsx",
		`export function Card({ title, items, onPick }) {
	const shown = items.filter((item) => item.n > 0 && item.n < 10);
	if (shown.length === 0) return <p className="empty">Nothing here, don't worry.</p>;
	return (
		<section aria-label={title}>
			{/* the user's own list */}
			<h2>{title}'s items</h2>
			<ul>
				{shown.map((item) => (
					<li key={item.id} onClick={() => onPick(item)}>
						{item.name} "quoted" // not a comment
					</li>
				))}
			</ul>
			{shown.length > 3 ? <b>many</b> : <i>few</i>}
			{shown.length < 3 && <em>few</em>}
		</section>
	);
}
`,
		"clean",
	],
	[
		"jsx",
		"export const rows = (xs) =>\n\txs.map((x) =>\n\t\tx.on ?\n\t\t\t<b key={x.id}>it's on</b>\n\t\t:\t<i key={x.id}>off</i>,\n\t);\n",
		"clean",
	],
	["jsx", "export const v = (on) =>\n\ton\n\t\t? <b>it's on</b>\n\t\t: <i>off</i>;\n", "clean"],
	[
		"jsx",
		'export function count(xs, max) {\n\tlet i = 0;\n\twhile (i++ < max && xs[i] < max) ;\n\tfor (let k = 0; k < xs.length; k++) if (xs.at(k) < max) i--;\n\treturn <b>{i < max ? "it\'s low" : "high"}</b>;\n}\n',
		"clean",
	],
	[
		"jsx",
		"export function f(xs) {\n\tconst out = [];\n\tfor (const x of xs) out.push(<b key={x}>it's</b>);\n\treturn out;\n}\n",
		"clean",
	],
];
const TSX_ORDINARY: readonly Form[] = [
	[
		"tsx",
		`export function Card({ title, items, onPick }: { title: string; items: { id: string; n: number; name: string }[]; onPick: (x: unknown) => void }) {
	const shown = items.filter((item) => item.n > 0 && item.n < 10);
	if (shown.length === 0) return <p className="empty">Nothing here, don't worry.</p>;
	return (
		<section aria-label={title}>
			{/* the user's own list */}
			<h2>{title}'s items</h2>
			<ul>
				{shown.map((item) => (
					<li key={item.id} onClick={() => onPick(item)}>
						{item.name} "quoted" // not a comment
					</li>
				))}
			</ul>
			{shown.length > 3 ? <b>many</b> : <i>few</i>}
			{shown.length < 3 && <em>few</em>}
		</section>
	);
}
`,
		"clean",
	],
	[
		"tsx",
		"export const rows = (xs: { id: string; on: boolean }[]) =>\n\txs.map((x) =>\n\t\tx.on ?\n\t\t\t<b key={x.id}>it's on</b>\n\t\t:\t<i key={x.id}>off</i>,\n\t);\n",
		"clean",
	],
	[
		"tsx",
		"export const v = (on: boolean) =>\n\ton\n\t\t? <b>it's on</b>\n\t\t: <i>off</i>;\n",
		"clean",
	],
	[
		"tsx",
		'export function count(xs: number[], max: number) {\n\tlet i = 0;\n\twhile (i++ < max && xs[i] < max) ;\n\tfor (let k = 0; k < xs.length; k++) if (xs.at(k) < max) i--;\n\treturn <b>{i < max ? "it\'s low" : "high"}</b>;\n}\n',
		"clean",
	],
	[
		"tsx",
		"export function f(xs: string[]) {\n\tconst out = [];\n\tfor (const x of xs) out.push(<b key={x}>it's</b>);\n\treturn out;\n}\n",
		"clean",
	],
	[
		"tsx",
		'const xs = [] as Array<number>;\nexport const ys = xs as unknown as ReadonlyArray<string>;\nexport const v = <b>{(xs as Array<number>).length < 3 ? "it\'s" : ""}</b>;\n',
		"clean",
	],
];
// Modules with type parameter lists, whose elements the scanner gives up.
const GENERIC_ORDINARY: readonly Form[] = [
	[
		"tsx",
		"export const id = <T,>(x: T): T => x;\nexport const pick = <T extends object>(x: T) => <b>it's {String(x)}</b>;\nexport type F = <T>(x: T) => void;\nexport const m = new Map<string, Array<number>>();\nexport const n = id<string>(\"it's\");\n",
		"clean",
	],
	[
		"tsx",
		"export interface F {\n\t<T>(x: T): T;\n\t(x: number): void;\n\t<T, U>(x: T, y: U): void;\n}\nexport const v = <b>it's</b>;\n",
		"clean",
	],
	[
		"tsx",
		'export const pick = <T extends object, K extends keyof T>(o: T, k: K): T[K] => o[k];\nconst s = "{";\nexport const v = <p>it\'s {s}</p>;\n',
		"clean",
	],
	[
		"tsx",
		"export const Row = <T extends Record<string, unknown>>(p: { item: T }) => {\n\t// it's a row\n\treturn <li title=\"a\">{String(p.item.id)}</li>;\n};\nexport const s = '{';\n",
		"clean",
	],
	[
		"tsx",
		'interface Item {\n\tid: string;\n}\nexport const id = <T extends Item>(x: T) => x;\nconst brace = "{";\nconst quote = "\'";\nexport const v = <p>it\'s {brace + quote}</p>;\n',
		"clean",
	],
	[
		"tsx",
		"export const id = <const T extends readonly string[]>(x: T) => x;\nexport const one = <const T,>(x: T) => x;\nexport const v = <p>it's {1}</p>;\n",
		"clean",
	],
	[
		"tsx",
		'export type Get = <T>(key: string, or: T) => T;\nconst s = "{";\nexport const v = <p>it\'s {s}</p>;\n',
		"clean",
	],
	[
		"tsx",
		"export type Get = <const T>(key: T) => T;\n// it's here\nexport const v = <p>it's</p>;\n",
		"clean",
	],
	[
		"tsx",
		'export type Get = <T extends object>(key: string, or: T) => T;\nconst s = "}";\nexport const v = <p>it\'s {s}</p>;\n',
		"clean",
	],
	[
		"tsx",
		'export interface Store {\n\t<T>(select: (s: object) => T): T;\n\t<T extends object>(select: T): T;\n\tget<T>(k: string): T;\n\tdelete<T>(k: T): void;\n\tnew <T>(k: T): Store;\n}\nexport const v = <p>it\'s {"{"}</p>;\n',
		"clean",
	],
	[
		"tsx",
		'export const v = (s?: { get: <T>(k: string) => T }) => <p>{s?.get?.<string>("it\'s")}</p>;\n',
		"clean",
	],
	[
		"tsx",
		"export const m = <T extends unknown, F = (x: T) => void>(f: F, x?: T) => [f, x];\nexport const v = <p>it's</p>;\n",
		"clean",
	],
	[
		"tsx",
		"const memo = <T,>(x: T) => x;\nexport const List = memo(<T extends { id: string }>({ items }: { items: T[] }) => (\n\t<ul>\n\t\t{items.map((i) => (\n\t\t\t<li key={i.id}>it's {i.id}</li>\n\t\t))}\n\t</ul>\n));\n",
		"clean",
	],
	[
		"tsx",
		'export class A {\n\trun = async <T,>(f: () => Promise<T>): Promise<T> => await f();\n\tget = <T extends object>(k: T) => k;\n\tdelete<T extends object>(k: T) {\n\t\treturn k;\n\t}\n}\nexport const v = <p>it\'s {"{"}</p>;\n',
		"clean",
	],
	[
		"tsx",
		'export type R<F> = F extends <T>(x: T) => infer U ? U : never;\nexport type M<T> = { [K in keyof T]: <U>(u: U) => T[K] };\nexport const v = <p>it\'s {"{"}</p>;\n',
		"clean",
	],
	["tsx", "export const o = { yield<T>(x: T) { return x; } };\n", "clean"],
	[
		"tsx",
		'export const f = <const T = "a">(x: T) => x;\nexport const v = <p title="it\'s">it\'s</p>;\n',
		"clean",
	],
	[
		"tsx",
		'export const f = <const T extends string = "a">(x: T) => x;\nexport const v = <p>it\'s</p>;\n',
		"clean",
	],
	[
		"tsx",
		"export const f = <T extends string = 'a'>(x: T): T => x;\nexport const v = <p>it's</p>;\n",
		"clean",
	],
	[
		"tsx",
		"export const v = <p>it\u00a0is</p>;\nexport const f = <T extends object>(x: T) => <b>it's {String(x)}</b>;\n",
		"clean",
	],
	[
		"tsx",
		"export const f = <T extends string, K extends keyof T>(x: T, k: K) => x[k];\nexport const g = <T extends { a: string }>({ a }: T) => <p>it's {a}</p>;\n",
		"clean",
	],
];
const COMMA_LIST: readonly Form[] = [["tsx", "export const f = <T,>(x: T) => x;\n", "clean"]];
const DEFAULT_LIST: readonly Form[] = [
	["tsx", "export const f = <T = {}>(x: T) => x;\n", "clean"],
	["tsx", "export const f = <const T = {}>(x: T) => x;\n", "clean"],
];
const EXTENDS_ELEMENT: readonly Form[] = [
	["tsx", "export const v = <a extends=\"'\">it's</a>;\n", "clean"],
	["tsx", "export const v = <a extends>it's</a>;\n", "clean"],
	["tsx", 'export const v = <a extends="b" title="\\">it\'s</a>;\n', "clean"],
];
// Text after a list's > that an element would hold: a blank before a :, a line's start, and more
// places read both ways than the scanner explores.
const generic = (after: string): string =>
	`export const f = <T extends object>(x: T) => x;\n${after}\n`;
const AFTER_LIST: readonly Form[] = [
	[
		"tsx",
		generic("export const g = (on: boolean, a: number, b: number) => (on ? a < b : b);"),
		"clean",
	],
];
const LINE_AFTER_LIST: readonly Form[] = [["tsx", generic("/* {a\n/b/ } */"), "clean"]];
const PLACES_AFTER_LIST: readonly Form[] = [
	["tsx", generic("// {a {b}<i/> {c}<i/> {d}<i/> {e}<i/> {f}<i/> {g}<i/> {h}<i/>"), "clean"],
];
const ORDINARY: readonly Form[] = [
	...BOTH_ORDINARY,
	...GAPPED_ORDINARY,
	...JSX_ORDINARY,
	...TSX_ORDINARY,
	...GENERIC_ORDINARY,
	...COMMA_LIST,
	...DEFAULT_LIST,
	...EXTENDS_ELEMENT,
	...AFTER_LIST,
	...LINE_AFTER_LIST,
	...PLACES_AFTER_LIST,
];

interface Row {
	// The module and the file it loads, below their folder.
	readonly file: string;
	readonly target: string;
	readonly text: string;
	readonly read: Reading;
}

// Each form in each of its kinds, as a module of its own that loads a file of its own.
function rowsOf(forms: readonly Form[]): Row[] {
	return forms
		.flatMap(([kinds, form, read]) => kinds.split(" ").map((kind) => ({ kind, form, read })))
		.map(({ kind, form, read }, at) => {
			const name = String(at).padStart(2, "0");
			const target = `gen/${name}.mjs`;
			const text = form
				.replace("@load", 'import("./gen/x.mjs")')
				.replace("./gen/x.mjs", `./${target}`);
			return { file: `${name}.${kind}`, target, text, read };
		});
}

function readingBy(lib: Imports, { file, target, text }: Row): Reading {
	const read = lib.scanModule(text, lib.moduleOptions(file));
	if (read.open) return "open";
	const seen = read.literals.some(
		({ kind, value }) => kind === "dynamic" && value === `./${target}`,
	);
	return seen ? "seen" : "clean";
}

const modules = (dir: string, rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ file, text }) => [`${dir}/${file}`, text]));
const targets = (dir: string, rows: readonly Row[]): Record<string, string> =>
	Object.fromEntries(rows.map(({ target }) => [`${dir}/${target}`, ""]));

describe("the scanner on a < in a .jsx or .tsx module", () => {
	it("leaves a module open whose readings differ or whose element it can't read, and sees the load where they agree", () => {
		for (const row of rowsOf([...CLASSES.flat(), ...PROTOTYPE])) {
			expect([row.file, row.text, readingBy(imports, row)]).toEqual([row.file, row.text, row.read]);
		}
	});

	it("reads an ordinary module to its end", () => {
		for (const row of rowsOf(ORDINARY)) {
			expect([row.file, row.text, readingBy(imports, row)]).toEqual([row.file, row.text, "clean"]);
		}
	});

	it("reads a long module's type parameter lists one way, and refuses one with too many <b>( elements", () => {
		const arrows = Array.from(
			{ length: 60 },
			(_, at) =>
				`export const f${at} = <T extends { id: string }>(x: T) => <li title="a">it's {x.id}</li>;\nexport type F${at} = <T>(x: T) => T;\n`,
		);
		expect(imports.scanModule(arrows.join(""), { jsx: true, tsx: true }).open).toBe(false);
		const elements = (count: number): string =>
			Array.from({ length: count }, (_, at) => `export const v${at} = <b>(x)</b>;\n`).join("");
		const open = [6, 7].map(
			(count) => imports.scanModule(elements(count), { jsx: true, tsx: true }).open,
		);
		expect(open).toEqual([false, true]);
	});
});

describe("the gate on a < in a .jsx or .tsx module", () => {
	const dir = "packages/a/src";
	it("refuses each module it can't settle, and each file git doesn't list that one loads", async () => {
		const rows = rowsOf(CLASSES.flatMap(([form]) => (form === undefined ? [] : [form])));
		const refused = rows.map(({ file, target, read }) =>
			read === "open" ? `${dir}/${file} (unparsable)` : `${dir}/${target} (unlisted)`,
		);
		expect(await gateRefusals(repos, modules(dir, rows), targets(dir, rows))).toEqual(
			refused.sort(),
		);
	}, 120_000);

	it("passes ordinary modules, and a listed file's load where the readings agree", async () => {
		const seen = CLASSES.flat().filter(([, , read]) => read === "seen");
		const rows = rowsOf([...ORDINARY, ...seen]);
		expect(await gateRefusals(repos, { ...modules(dir, rows), ...targets(dir, rows) })).toEqual([]);
	}, 120_000);
});

// Each rule: its text in lib/imports.ts, what replaces it in a copy, how the copy reads the forms,
// and the forms, which the scanner reads another way.
const JSX_AT = "if (run % 2 === 1 || memberDot(tokens, tokens.length - 1)) return false;";
const MODIFIERS =
	'["const", "in", "out", "public", "private", "protected", "readonly", "static", "abstract"]';
const EXTENDS = 'return ["=", ">", "/"].includes(then) ? false : null;';
const PARENTHESIS = 'return next === ">" && then === "(" ? null : false;';
const CLOSING = "const slashes = [at + 1, afterBlanks(text, at + 1)];";
const NAME_END = 'isNameStart(text[end] ?? "") ||';
const GAP = 'const closing = c === "/" ? afterBlanks(text, i + 1) : -1;';
const UNREAD = 'unread = c === ":" || c === "\\\\";';
const OWN = "frame.own ??= { points: points.length, lineSlash };";
const LINES = "if (!stopped && !own.lineSlash) {";
const RULES: readonly (readonly [string, string, string, Reading, readonly Form[]])[] = [
	[
		"a < after a token a / is read both ways after is read both ways too",
		"if (list === false && !unsettled()) return true;",
		"if (list === false) return true;",
		"clean",
		[...AFTER_VALUE, ...FOR_HEAD],
	],
	[
		"blanks and comments may stand between a < and an element's name",
		'const first = text[afterBlanks(text, i + 1)] ?? "";',
		'const first = text[i + 1] ?? "";',
		"clean",
		GAPPED,
	],
	[
		"a start tag's name comes after blanks and comments",
		'i++;\n\t\ttagBlank();\n\t\tif (text[i] === ">") {',
		'i++;\n\t\tif (text[i] === ">") {',
		"open",
		GAPPED,
	],
	[
		"a name with an escape starts an element",
		'if (first !== ">" && first !== "\\\\" && !isNameStart(first)) return false;',
		'if (first !== ">" && !isNameStart(first)) return false;',
		"clean",
		[...ESCAPED, ...ESCAPED_NEST],
	],
	[
		"an element whose name the scanner can't read stays open",
		'endJsx(startTag(frame) ? readJsx(frame) : "bad");',
		"startTag(frame);\n\t\t\tendJsx(readJsx(frame));",
		"clean",
		ESCAPED_NEST,
	],
	[
		"a < that starts a line after a token that may end a value leaves the module open",
		"if (line && mayEndValue(tokens, tokens.length - 1)) lineSlash = true;",
		"",
		"clean",
		LINE_START,
	],
	[
		"the second < of a << starts no element",
		JSX_AT,
		"if (memberDot(tokens, tokens.length - 1)) return false;",
		"clean",
		SHIFTED,
	],
	[
		"a < after a << may start an element",
		JSX_AT,
		"if (run > 0 || memberDot(tokens, tokens.length - 1)) return false;",
		"clean",
		SHIFTED_ELEMENT,
	],
	[
		"a < and a blank before another make no <<",
		"&& tokens.at(-1 - run)?.end === i - run) run++;",
		") run++;",
		"clean",
		COMPARED_ELEMENT,
	],
	[
		"a < after ?. opens type arguments",
		JSX_AT,
		"if (run % 2 === 1) return false;",
		"clean",
		CHAINED.slice(0, 2),
	],
	[
		"a type parameter list has blanks and comments between its words",
		"const from = afterBlanks(text, at);\n\t\tat = Math.max(",
		'const from = /\\s/.test(text[at] ?? "") ? at + 1 : at;\n\t\tat = Math.max(',
		"clean",
		[...GAPPED_LIST, ...EXTENDED_LIST],
	],
	[
		"const may stand before a type parameter",
		MODIFIERS,
		MODIFIERS.replace('"const", ', ""),
		"clean",
		CONST_LIST,
	],
	[
		"any modifier may stand before a type parameter",
		"while (TYPE_MODIFIERS.has(name)",
		'while (name === "const"',
		"clean",
		MODIFIED_LIST,
	],
	["<T, opens a type parameter list", 'if (next === ",") return true;', "", "open", COMMA_LIST],
	[
		"<T = opens a type parameter list",
		'if (next === "=") return modifier ? null : true;',
		"",
		"open",
		DEFAULT_LIST,
	],
	[
		"<const T = may start an element",
		'if (next === "=") return modifier ? null : true;',
		'if (next === "=") return true;',
		"clean",
		MODIFIER_ELEMENT,
	],
	["<T extends X may start an element", EXTENDS, "return true;", "clean", EXTENDS_ATTRIBUTE],
	["<T extends X may open a type parameter list", EXTENDS, "return false;", "clean", EXTENDED_LIST],
	["extends = or extends > starts an element", EXTENDS, "return null;", "open", EXTENDS_ELEMENT],
	[
		"<T>( may open a type parameter list",
		PARENTHESIS,
		"return false;",
		"clean",
		[...LIST, ...CONST_LIST, ...GAPPED_LIST, ...NAMED_LIST],
	],
	[
		"<T>( may start an element",
		PARENTHESIS,
		'return next === ">" && then === "(";',
		"clean",
		[...UNFINISHED, ...GAPPED_CLOSE, ...COMMENT_CLOSE],
	],
	[
		"a fragment opens no type parameter list",
		"if (!isNameStart(name)) return false;",
		"",
		"clean",
		FRAGMENT,
	],
	[
		"a place that may start an element or open a list is read both ways",
		"points.push(i);\n\t\treturn !flips.has(i);",
		"return true;",
		"clean",
		[...AFTER_VALUE, ...FOR_HEAD, ...LIST, ...CONST_LIST, ...GAPPED_LIST, ...EXTENDED_LIST],
	],
	[
		"an element that can't be read to its end is a list where nothing closes it",
		"failed = place.point;",
		"",
		"open",
		GENERIC_ORDINARY,
	],
	[
		"an element a closing tag follows stays open",
		" && !closedAfter(text, place.point)",
		"",
		"clean",
		[...UNFINISHED, ...GAPPED_CLOSE, ...COMMENT_CLOSE],
	],
	[
		"a closing tag has blanks and comments before its /",
		CLOSING,
		"const slashes = [at + 1];",
		"clean",
		GAPPED_CLOSE,
	],
	[
		"a <// may start a closing tag",
		CLOSING,
		"const slashes = [afterBlanks(text, at + 1)];",
		"clean",
		COMMENT_CLOSE,
	],
	[
		"a <// leaves the element unread",
		'if (text[i + 2] === "/") return "bad";',
		"",
		"clean",
		COMMENT_CHILD,
	],
	[
		"a blank or a comment may stand inside the /> of an element that may be a list",
		GAP,
		'const closing = c === "/" ? i + 1 : -1;',
		"clean",
		GAPPED_END,
	],
	[
		"a blank or a comment may stand inside />",
		GAP,
		'const closing = c === "/" ? i + 1 : -1;',
		"open",
		GAPPED_ORDINARY,
	],
	["a blank before a name's : is unread", UNREAD, 'unread = c === "\\\\";', "clean", NAMESPACE],
	[
		"an escape in an attribute's name is unread",
		UNREAD,
		'unread = c === ":";',
		"clean",
		ATTRIBUTE_ESCAPE,
	],
	[
		"an element as an attribute's value is unread",
		'unread = quote === "<";',
		"",
		"clean",
		ELEMENT_VALUE,
	],
	[
		"a string with a backslash after a comment is unread",
		'if (text.slice(equals, i).includes("/") && text.slice(i, end).includes("\\\\")) {',
		"if (false) {",
		"clean",
		COMMENT_VALUE,
	],
	[
		"a string with a backslash after a comment may be an element's",
		'unread = true;\n\t\t\t\t\t\treturn "bad";',
		'return "bad";',
		"clean",
		COMMENT_VALUE_LIST,
	],
	[
		"an element left open in another's start tag leaves that one unread",
		"const stopped = place.own === undefined && (unread || inner);",
		"const stopped = place.own === undefined && unread;",
		"clean",
		NESTED,
	],
	[
		"a line's start in an element's own start tag leaves it unread",
		LINES,
		"if (!stopped) {",
		"clean",
		NESTED_LINE,
	],
	[
		"the places in the own start tag of an element that can't be read count",
		"for (const point of read.points) points.add(point);\n\t\tif (read.failed < 0) {",
		"if (read.failed < 0) {\n\t\t\tfor (const point of read.points) points.add(point);",
		"clean",
		NESTED_SLASH,
	],
	["what comes after a list isn't unread", OWN, "", "open", AFTER_LIST],
	[
		"a line's start after a list doesn't count",
		LINES,
		"if (!stopped && !lineSlash) {",
		"open",
		LINE_AFTER_LIST,
	],
	[
		"the places after a list don't count",
		"points.length = own.points;",
		"",
		"open",
		PLACES_AFTER_LIST,
	],
	[
		"a blank past ASCII ends a name",
		NAME_END,
		'/[\\w$\\u0080-\\uffff]/.test(text[end] ?? "") ||',
		"clean",
		[...WIDE_CLOSE, ...WIDE_ATTRIBUTE, ...WIDE_LIST],
	],
	[
		"a blank past ASCII may stand before a name",
		'if (space.test(text[j] ?? "")) j++;',
		'if (/\\s/.test(text[j] ?? "")) j++;',
		"clean",
		WIDE_GAP,
	],
	[
		"a prototype use that one reading hides leaves the module open",
		COMPARISON,
		comparisonWithout("classUses"),
		"clean",
		PROTOTYPE,
	],
];

describe("mutations: each rule taken out reads the forms it holds another way", () => {
	it.each(RULES)(
		"%s",
		(_rule, from, to, read, forms) => {
			const copy = scannerCopy(copies, from, to);
			for (const row of rowsOf(forms)) {
				expect([row.text, readingBy(imports, row)]).toEqual([row.text, row.read]);
				expect([row.text, readingBy(copy, row)]).toEqual([row.text, read]);
			}
		},
		60_000,
	);
});
