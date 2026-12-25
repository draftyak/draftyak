// The string literals of a JS or TS module, each with the kind of code that uses it. A small
// tokenizer skips comments and regular expressions, reads template expressions as code and cooks
// escapes, so a sample inside a string, a comment or a pattern is never taken for an import, but
// for what tsc or Node read there too: a /** */ comment's JSDoc imports, a triple-slash directive
// and a thread's eval code. An escaped specifier reads as what it loads. The gate reads modules
// with it; it never runs them.
export type LiteralKind =
	| "static"
	| "type"
	| "bare"
	| "dynamic"
	| "require"
	| "create-require"
	| "resolve"
	| "url"
	| "reference-path"
	| "reference-types"
	| "mock"
	| "worker"
	| "jsdoc"
	| "declare"
	| "glob"
	| "other";

export interface Literal {
	readonly value: string;
	readonly kind: LiteralKind;
	// Whether the value holds a template's substitution, written ${}: a part only the running code
	// knows. A plain string that holds the same text holds it as written.
	readonly computed?: boolean;
	// For a url value, the loading call that loads the URL made from it (import(new URL(…).href)).
	readonly via?: LiteralKind;
}

// Why a loading call or a directive isn't placed: the call's argument is a template with a
// substitution, a literal joined to another part with + (mixed), a template whose fixed text starts
// with a scheme, or any other value the scanner can't read as literals; require, its resolve, a
// made require or import.meta.resolve takes a second argument, which moves where resolution starts;
// the directive is a triple-slash one tsc reads in a form the scanner doesn't (an attribute it
// doesn't know, or one without a quoted value), or an AMD one; a require made from another base
// than the module, or bound where the scanner can't place it, takes a relative or absolute literal;
// a loading call's callee, or a runner config's key, is written in a form the scanner doesn't read
// (unread); a Vitest mock call may load a __mocks__ file in place of the module it names (mocked);
// and a runner config, or a module it reads, uses Proxy, which answers for keys no reader sees:
// write the object out there with its keys instead (proxy).
export type UnplacedWhy =
	| "template"
	| "mixed"
	| "scheme"
	| "computed"
	| "second-argument"
	| "directive"
	| "other-base"
	| "unread"
	| "mocked"
	| "proxy";

// A loading call or directive whose target the scanner can't place as one or more literals.
export interface Unplaced {
	// The call's kind, or the directive's tag.
	readonly call: string;
	readonly why: UnplacedWhy;
	// The call's tokens as written, joined by one space; a template counts as one.
	readonly tokens: string;
	// The import a prototype use reads as another module's class (classUses).
	readonly origin?: ClassOrigin;
}

// The module specifier of an import and the name the module exports.
export interface ClassOrigin {
	readonly source: string;
	readonly name: string;
}

const sameOrigin = (a: ClassOrigin, b: ClassOrigin): boolean =>
	a.source === b.source && a.name === b.name;

export interface ScannedModule {
	readonly literals: readonly Literal[];
	readonly unplaced: readonly Unplaced[];
	// The prototype uses of a class another module exports, each with its origin: refs-modules reports
	// one unless the listed module the origin's specifier reaches lists the origin's name among its
	// classExports.
	readonly classUses?: readonly Unplaced[];
	// The names the module exports a class or a function declaration under, which it binds no other
	// way.
	readonly classExports?: readonly string[];
	// Whether the text ends inside a template, a template's substitution, a block comment or a JSX
	// element, or holds a / that starts a line after a token that may end a value, where a regular
	// expression that compiles could start, or a < there that could start an element: the scanner lost
	// its place there, or the file isn't code, and nothing after that point was read as code.
	readonly open: boolean;
}

interface Token {
	readonly type: "name" | "punct" | "string" | "value";
	readonly value: string;
	// A string's or template's place in the scanned literals, and the token after it (for a
	// template, after its expressions).
	readonly literal: number;
	after: number;
	// Whether a line break (LF, CR, U+2028 or U+2029) comes before the token.
	readonly line: boolean;
	// For a ), whether it closes the parentheses after if, while, for or with; for an of or in,
	// whether it stands in a for head's own parentheses, where it may be the head's keyword.
	readonly head: boolean;
	// Where the token starts and ends in the text; a template ends after its closing backtick.
	readonly start: number;
	end: number;
}

interface Scanned {
	value: string;
	kind: LiteralKind | null;
	computed?: boolean;
	via?: LiteralKind;
}

// Template literals, so lib/registry.test.ts's scan for bare specifiers never reads one as an import.
const IMPORT = `import`;
const FROM = `from`;

// A blank: JavaScript's, and U+0085 and U+200B, which tsc and Vite's parser read as blanks too.
const space = /[\s\u0085\u200b]/;
const digit = /[0-9]/;
const isNameStart = (c: string): boolean =>
	/[A-Za-z_$]/.test(c) || (c.charCodeAt(0) > 0x7f && !space.test(c));
const isPunct = (token: Token | undefined, value: string): boolean =>
	token?.type === "punct" && token.value === value;
const isName = (token: Token | undefined, value: string): boolean =>
	token?.type === "name" && token.value === value;
// Whether tokens[at] is a member's dot: a . that isn't the last of a spread's or a rest's three.
const memberDot = (tokens: readonly Token[], at: number): boolean =>
	isPunct(tokens[at], ".") && !isPunct(tokens[at - 1], ".");

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
	n: "\n",
	r: "\r",
	t: "\t",
	b: "\b",
	f: "\f",
	v: "\v",
};
// A legacy octal escape's digits, as a script reads them: up to three from 0 to 3, two from 4 to 7.
const OCTAL = /[0-3][0-7]{0,2}|[4-7][0-7]?/y;
// A code point escape's braces, with any number of hex digits.
const BRACED = /\{([0-9A-Fa-f]+)\}/y;

// The text an escape at text[at] (a backslash) stands for, and where it ends.
function escaped(text: string, at: number): { readonly text: string; readonly end: number } {
	const c = text[at + 1] ?? "";
	const simple = SIMPLE_ESCAPES[c];
	if (simple !== undefined) return { text: simple, end: at + 2 };
	OCTAL.lastIndex = at + 1;
	const octal = OCTAL.exec(text)?.[0];
	if (octal !== undefined) {
		return { text: String.fromCharCode(Number.parseInt(octal, 8)), end: at + 1 + octal.length };
	}
	if (c === "x") {
		const hex = /^[0-9A-Fa-f]{2}/.exec(text.slice(at + 2, at + 4))?.[0];
		if (hex !== undefined)
			return { text: String.fromCharCode(Number.parseInt(hex, 16)), end: at + 4 };
	}
	if (c === "u") {
		BRACED.lastIndex = at + 2;
		const braced = BRACED.exec(text);
		const point = braced?.[1] === undefined ? Number.NaN : Number.parseInt(braced[1], 16);
		if (braced !== null && point <= 0x10ffff) {
			return { text: String.fromCodePoint(point), end: at + 2 + braced[0].length };
		}
		const hex = /^[0-9A-Fa-f]{4}/.exec(text.slice(at + 2, at + 6))?.[0];
		if (hex !== undefined)
			return { text: String.fromCharCode(Number.parseInt(hex, 16)), end: at + 6 };
	}
	// A line continuation stands for nothing.
	if (c === "\r") return { text: "", end: text[at + 2] === "\n" ? at + 3 : at + 2 };
	if (c === "\n" || c === "\u2028" || c === "\u2029") return { text: "", end: at + 2 };
	return { text: c, end: at + 2 };
}

export function lineEnd(text: string, from: number): number {
	const end = /[\n\r\u2028\u2029]/g;
	end.lastIndex = from;
	return end.exec(text)?.index ?? text.length;
}

const LINE_BREAK = /[\n\r\u2028\u2029]/;

// The names after which an expression or a statement starts: a / after one starts a regular
// expression. of is one only in a for head.
const EXPRESSION_KEYWORDS = new Set([
	...["return", "typeof", "instanceof", "in", "new", "delete", "void", "throw"],
	...["case", "do", "else", "yield", "await", "default", "extends"],
	...["debugger", "break", "continue"],
]);
const STATEMENT_HEADS = new Set(["if", "while", "for", "with"]);

// Whether tokens[at] ends a value, which makes a / after it a division rather than the start of a
// regular expression: a string, a number, a regular expression or a template's end; a name but a
// keyword above, and any name after a member's dot or a #; a ) but one that closes a statement
// head's parentheses; a ]; and a postfix !, ++ or --, which TypeScript and JavaScript read only on
// the line of the value before it.
function endsValue(tokens: readonly Token[], at: number, slash = false): boolean {
	const token = tokens[at];
	if (token === undefined) return false;
	if (token.type === "string" || token.type === "value") return true;
	if (token.type === "name") {
		// delete after a spread's dots is the operator, whose operand may stand in parentheses.
		const spread = isPunct(tokens[at - 1], ".") && !memberDot(tokens, at - 1);
		if (spread && token.value === "delete") return false;
		// A word after a spread's dots is an operator or a name: for a / it is no member's name, and for a ( or
		// a [ it counts as a value's end, so that a call or a member on it is read.
		const dotted = slash ? memberDot(tokens, at - 1) : isPunct(tokens[at - 1], ".");
		if (dotted || isPunct(tokens[at - 1], "#")) return true;
		// A label after break or continue on their line ends a statement, not a value.
		const jump = isName(tokens[at - 1], "break") || isName(tokens[at - 1], "continue");
		const label = jump && !token.line;
		return !label && !EXPRESSION_KEYWORDS.has(token.value) && !(token.value === "of" && token.head);
	}
	if (token.value === ")") return !token.head;
	if (token.value === "]") return true;
	if (["!", "++", "--"].includes(token.value))
		return !token.line && endsValue(tokens, at - 1, slash);
	return false;
}

// Whether tokens[at] may end a value or a type: a token endsValue takes, a ] among them; a }, a ), a
// ++ or a --; or yield, await or void, which may be names or end a type. A line break after one
// may end the statement there, so that a / on the next line starts a regular expression, or not, so
// that it divides.
function mayEndValue(tokens: readonly Token[], at: number): boolean {
	const token = tokens[at];
	if (token === undefined) return false;
	if (endsValue(tokens, at, true)) return true;
	if (token.type === "punct") return ["}", ")", "++", "--"].includes(token.value);
	return token.type === "name" && ["yield", "await", "void"].includes(token.value);
}

// Past the blanks and comments from text[at].
function afterBlanks(text: string, at: number): number {
	let j = at;
	for (;;) {
		if (space.test(text[j] ?? "")) j++;
		else if (text.startsWith("/*", j)) {
			const end = text.indexOf("*/", j + 2);
			j = end < 0 ? text.length : end + 2;
		} else if (text.startsWith("//", j)) j = lineEnd(text, j);
		else return j;
	}
}

// Where the name at text[at] ends, at itself where none starts; a JSX name goes on past -, : and .
function nameEnd(text: string, at: number, jsx = false): number {
	let end = at;
	while (
		isNameStart(text[end] ?? "") ||
		(end > at && digit.test(text[end] ?? "")) ||
		(jsx && end > at && /[-:.]/.test(text[end] ?? ""))
	)
		end++;
	return end;
}

// The words tsc's parser takes before a type parameter's name, though its checker refuses most.
const TYPE_MODIFIERS = new Set([
	...["const", "in", "out", "public", "private", "protected", "readonly", "static", "abstract"],
	...["override", "declare", "async", "accessor"],
]);

// Whether the words after the < at text[start], where an expression or a type starts, open a type
// parameter list in a .tsx file: <T, and <T = do, as no element starts so (true); <T extends X and
// <T>( may, as an element's attribute or its text may follow its name so, and so may one with a
// modifier before the name, which an element has for its own (null); nothing else does (false).
function typeList(text: string, start: number): boolean | null {
	let at = start + 1;
	const word = (): string => {
		const from = afterBlanks(text, at);
		at = Math.max(nameEnd(text, from), from + 1);
		return text.slice(from, at);
	};
	let name = word();
	let next = word();
	let modifier = false;
	while (TYPE_MODIFIERS.has(name) && isNameStart(next) && next !== "extends") {
		modifier = true;
		name = next;
		next = word();
	}
	if (!isNameStart(name)) return false;
	if (next === ",") return true;
	if (next === "=") return modifier ? null : true;
	const then = word();
	if (next === "extends") return ["=", ">", "/"].includes(then) ? false : null;
	return next === ">" && then === "(" ? null : false;
}

// Whether a closing tag of the element whose < is text[start] comes after it. A comment may stand
// around the /, and tsc reads the </ of <//**/a> first.
function closedAfter(text: string, start: number): boolean {
	const nameAt = (at: number): string => {
		const from = afterBlanks(text, at);
		return text.slice(from, nameEnd(text, from, true));
	};
	const name = nameAt(start + 1);
	for (let at = text.indexOf("<", start + 1); at >= 0; at = text.indexOf("<", at + 1)) {
		const slashes = [at + 1, afterBlanks(text, at + 1)];
		if (slashes.some((slash) => text[slash] === "/" && nameAt(slash + 1) === name)) return true;
	}
	return false;
}

// Where the regular expression starting at text[start] ends, flags included; -1 if the line ends
// first, which makes the slash a division after all.
function regexEnd(text: string, start: number): number {
	const lineBreak = (c: string): boolean =>
		c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";
	let inClass = false;
	for (let j = start + 1; j < text.length; j++) {
		const c = text[j] ?? "";
		if (lineBreak(c)) return -1;
		if (c === "\\") {
			if (lineBreak(text[j + 1] ?? "")) return -1;
			j++;
		} else if (c === "[") inClass = true;
		else if (c === "]") inClass = false;
		else if (c === "/" && !inClass) {
			let end = j + 1;
			while (/[A-Za-z]/.test(text[end] ?? "")) end++;
			return end;
		}
	}
	return -1;
}

// The tokens that can't settle a slash after them: a } may end a block or an object, a ) a
// statement head's parentheses or a value's (a type's among them), a ] a value or a type, and a ++
// or -- may follow a name a script reads as a value and the scanner as a keyword. No module on the
// real trees holds a regular expression there, so a slash there that the scanner reads as one, or
// from which one could be read, is refused.
const UNSETTLED_BEFORE: ReadonlySet<string> = new Set(["}", ")", "]", "++", "--"]);

// Whether a regular expression could start at the / at text[start]: one that ends on its line
// (regexEnd), with a pattern and flags that compile. A slash from which none could be read divides
// in every reading.
function regexAt(text: string, start: number): boolean {
	const end = regexEnd(text, start);
	if (end < 0) return false;
	let close = end - 1;
	while (/[A-Za-z]/.test(text[close] ?? "")) close--;
	try {
		new RegExp(text.slice(start + 1, close), text.slice(close + 1, end));
		return true;
	} catch {
		return false;
	}
}

// A slash after UNSETTLED_BEFORE's tokens, alone or with a run of ! on their line, that is read as a
// regular expression, or from which one could be read (scan's slashes), reported as a use the scanner
// can't read: the regular expression as written.
const slashUse = (text: string, at: number): Unplaced => ({
	call: "/",
	why: "unread",
	tokens: text.slice(at, regexEnd(text, at)),
});

// A quoted string from text[at] (its quote) to the same quote or the line's end, escapes cooked,
// and where it ends.
function quoted(text: string, at: number): { readonly value: string; readonly end: number } {
	const quote = text[at];
	let value = "";
	let j = at + 1;
	while (j < text.length) {
		const d = text[j] ?? "";
		if (d === quote || d === "\n" || d === "\r") break;
		if (d === "\\") {
			const cooked = escaped(text, j);
			value += cooked.text;
			j = cooked.end;
		} else {
			value += d;
			j++;
		}
	}
	return { value, end: text[j] === quote ? j + 1 : j };
}

// A JSDoc tag's start: an @ and a letter, after a blank, a * or a {.
const TAG = new RegExp(`(?<=${space.source}|[*{])@[A-Za-z]`, "y");
// An import type: import( and a quoted string, as a word of its own.
const IMPORT_TYPE = new RegExp(`(?<![\\w$])import${space.source}*\\(${space.source}*(?=["'])`, "y");

// A line break in a comment, with the blanks and the one * that start the line after it, which
// tsc's JSDoc reader skips.
const JSDOC_MARGIN = new RegExp(
	`(\\r\\n|${LINE_BREAK.source})(?:(?!${LINE_BREAK.source})${space.source})*\\*?`,
	"g",
);

// What a /** */ comment imports for tsc, which reads JSDoc in JavaScript with allowJs and checkJs:
// each import( followed by a quoted string, and each quoted string of an @import tag, up to the
// next tag, each line read past its leading blanks and *. /**/ and other block comments import
// nothing.
function jsdoc(written: string): string[] {
	if (!written.startsWith("/**") || written.startsWith("/**/")) return [];
	const comment = written.replace(JSDOC_MARGIN, "$1");
	const values: string[] = [];
	let tag = false;
	for (let k = 3; k < comment.length; ) {
		const c = comment[k] ?? "";
		TAG.lastIndex = k;
		IMPORT_TYPE.lastIndex = k;
		if (TAG.test(comment)) {
			tag = /^@import(?![\w$])/.test(comment.slice(k, k + 8));
			k += 2;
		} else if (IMPORT_TYPE.test(comment)) {
			const string = quoted(comment, IMPORT_TYPE.lastIndex);
			values.push(string.value);
			k = string.end;
		} else if (tag && (c === '"' || c === "'")) {
			const string = quoted(comment, k);
			values.push(string.value);
			k = string.end;
		} else k++;
	}
	return values;
}

// A triple-slash reference's attributes, by name in any case, as tsc reads them: path, a file from
// the module's folder, and types, a package; lib, no-default-lib, resolution-mode and preserve name
// nothing of the checkout.
const REFERENCE_KINDS: Readonly<Record<string, LiteralKind | null>> = {
	path: "reference-path",
	types: "reference-types",
	lib: null,
	"no-default-lib": null,
	"resolution-mode": null,
	preserve: null,
};
const DIRECTIVE = /^\/\/\/\s*<([A-Za-z-]+)/;
const ATTRIBUTE = /\s*([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

// A triple-slash directive in a // comment: the reference's path and types values, and the
// directive's tag when tsc reads it in a form this reader doesn't: an attribute REFERENCE_KINDS
// doesn't hold, one without a quoted value, or an AMD directive.
function directive(comment: string): { readonly found: Scanned[]; readonly unread: string | null } {
	const tag = DIRECTIVE.exec(comment);
	const name = tag?.[1]?.toLowerCase() ?? "";
	if (name.startsWith("amd-")) return { found: [], unread: name };
	if (tag === null || name !== "reference") return { found: [], unread: null };
	const found: Scanned[] = [];
	let unread = false;
	let end = tag[0].length;
	ATTRIBUTE.lastIndex = end;
	for (let match = ATTRIBUTE.exec(comment); match !== null; match = ATTRIBUTE.exec(comment)) {
		const kind = REFERENCE_KINDS[match[1]?.toLowerCase() ?? ""];
		if (kind === undefined) unread = true;
		else if (kind !== null) found.push({ value: match[2] ?? match[3] ?? "", kind });
		end = ATTRIBUTE.lastIndex;
	}
	const rest = comment.slice(end);
	if (rest.trim() !== "" && !/^\s*\/?>/.test(rest)) unread = true;
	return { found, unread: unread ? name : null };
}

// How a module is read: as JSX too (.jsx and .tsx), with TypeScript's reading of a < that may start
// type parameters instead (.tsx), and as an ES module (which its file name and package say).
export interface ModuleOptions {
	readonly jsx?: boolean;
	readonly tsx?: boolean;
	// Whether Node loads it as an ES module, where __filename and require are globals.
	readonly esm?: boolean;
	// The names it imports exported runners by, each with the child process call the runner makes,
	// which a call of the name is read as.
	readonly runners?: ReadonlyMap<string, string>;
	// The names it imports the other exported runners by, each with the child the runner starts
	// (RunnerShape), null where it is one of two; the namespaces it imports holding them by name; the
	// runners a module it loads in place exports, by the loading call's literal; and its own exported
	// runners.
	readonly shapes?: ReadonlyMap<string, RunnerRow | null>;
	readonly spaces?: ReadonlyMap<string, RunnerSpace>;
	readonly loads?: (kind: LiteralKind, value: string) => RunnerSpace;
	readonly own?: ReadonlyMap<string, RunnerRow>;
}

// The runners a module exports, each by its name: exec.ts's child call, a row, a namespace of them
// (export * as name from, or an exported object whose methods are rows), or null for one of two
// different runners.
export type RunnerSpace = ReadonlyMap<string, RunnerExport>;
export type RunnerExport = string | RunnerRow | { readonly space: RunnerSpace } | null;

// A runner's row, or the row of a function that returns an object holding its caller's value at a
// key, by the place the call gives it at ({ nodeBin: "@1" }).
export type RunnerRow = RunnerShape | { readonly returns: Readonly<Record<string, string>> };

// The child an exported runner starts, as a call of it gives it each value: by a place, "@", the
// argument's index, then each key of an object or index of an array it is read through ("@0",
// "@0.nodeBin", "@1.env"); "@1+" is every argument from the second on, each a word.
export interface RunnerShape {
	// The program: a place, or the name of the one the runner starts itself; fallback, the one it
	// starts where the call gives none at the place.
	readonly program: string;
	readonly fallback?: string;
	// The words the runner puts first: literals, or the call's value at a place.
	readonly first?: readonly string[];
	// The call's own words: a list at a place, or every argument from an index on; drop, how many
	// of the list's first entries the runner takes as its program rather than as words.
	readonly words?: string;
	readonly drop?: number;
	// A docker spec's command, which its container runs, and the Dockerfile it builds.
	readonly cmd?: string;
	readonly dockerfile?: string;
	// Whether the runner returns a Node binary it fetched.
	readonly fetches?: boolean;
	// The shapes of a value the reader can't read as a literal that the runner's row bounds.
	readonly bounds?: readonly RunnerBound[];
}

// The options a module's file name gives.
export function moduleOptions(file: string): ModuleOptions {
	const jsx = /\.[jt]sx$/i.test(file);
	return jsx ? { jsx, tsx: /\.tsx$/i.test(file) } : {};
}

// A JSX element being read: the elements open in it, innermost last ("" for a fragment), whether
// the reader is inside the innermost one's start tag, and where it starts when a type parameter list
// may start there too (-1 otherwise).
interface JsxFrame {
	readonly kind: "jsx";
	braces: number;
	readonly open: string[];
	tag: boolean;
	readonly point: number;
	// How many places read both ways the scan had found, and its lineSlash, where the element's own
	// start tag ended; not set before.
	own?: { readonly points: number; readonly lineSlash: boolean };
}

// A template whose ${ } expression is being read, with the braces opened in it.
interface TemplateFrame {
	readonly kind: "template";
	readonly token: number;
	braces: number;
}

// The places the token before can't settle, read the other way. Each is where a /, or with jsx a <
// that may start an element, starts after a }, a > that isn't an arrow's, yield, await, void, a for
// head's of, or a ++ or -- that isn't a plain value's postfix one, with or without a run of !
// between, or where an HTML-like comment opener (<!--, or --> that starts a line) starts. A } may
// end a block or an object, a > may close type arguments, yield, await and of may be names, void may
// end a type, a ++ or -- may be a postfix one after any of these, and a script reads those openers
// as comments while a module doesn't. With jsx, a < that starts an expression starts a JSX element,
// whose text and attribute strings are data and whose { } expressions are code; with tsx, one that a
// type parameter list may start at too (typeList) is a place read both ways as well, unless `code`
// holds it. A JSX element the reader can't read to its end leaves the text open, unless only such a
// list can be there (failed), and so does a / or a < that starts a line after a token that may end a
// value, where a regular expression that compiles or an element could start.
function scan(
	text: string,
	flips: ReadonlySet<number> = new Set(),
	options: ModuleOptions = {},
	code: ReadonlySet<number> = new Set(),
): {
	readonly tokens: Token[];
	readonly found: Scanned[];
	readonly open: boolean;
	readonly directives: Unplaced[];
	// The places scan read one way that could be read the other.
	readonly points: readonly number[];
	// The place whose JSX element couldn't be read to its end, so that only a type parameter list can
	// be there; -1 for none.
	readonly failed: number;
	// Each slash after UNSETTLED_BEFORE's tokens, alone or with a run of ! on their line, read as a
	// regular expression or from which one could be read.
	readonly slashes: readonly number[];
} {
	const points: number[] = [];
	const slashes: number[] = [];
	const tokens: Token[] = [];
	const found: Scanned[] = [];
	// Templates whose ${ } expression and JSX elements whose { } expression is being read, innermost
	// last.
	const frames: (TemplateFrame | JsxFrame)[] = [];
	// Whether the text ended inside a template's text or a block comment.
	let unended = false;
	// Whether a / that starts a line after a token that may end a value (mayEndValue) can start a
	// regular expression that compiles, or a < there an element: it divides, or compares, unless the
	// line break ended the statement.
	let lineSlash = false;
	// Whether the reader stopped at a form of a start tag that it doesn't read and the parsers do.
	let unread = false;
	const directives: Unplaced[] = [];
	// The parentheses open here, innermost last: whether each follows if, while, for or with, and
	// whether it is a for head.
	const parens: { head: boolean; loop: boolean }[] = [];
	let i = 0;
	let line = false;
	// Where the token being read starts.
	let from = 0;
	const push = (type: Token["type"], value: string, literal = -1, head = false): number => {
		const at =
			tokens.push({ type, value, literal, after: -1, line, head, start: from, end: -1 }) - 1;
		line = false;
		return at;
	};
	// Reads template text up to the template's end (true) or its next ${ (false), or to the text's
	// end, which leaves the template open.
	const templateText = (entry: Scanned): boolean => {
		while (i < text.length) {
			const c = text[i] ?? "";
			if (c === "`") {
				i++;
				return true;
			}
			if (c === "\\") {
				const cooked = escaped(text, i);
				entry.value += cooked.text;
				i = cooked.end;
			} else if (c === "$" && text[i + 1] === "{") {
				// biome-ignore lint/suspicious/noTemplateCurlyInString: stands for the substitution's value.
				entry.value += "${}";
				entry.computed = true;
				i += 2;
				return false;
			} else {
				entry.value += c;
				i++;
			}
		}
		// The text ends inside the template.
		unended = true;
		return true;
	};
	const endTemplate = (token: number): void => {
		push("value", "`");
		const template = tokens[token];
		if (template !== undefined) {
			template.after = tokens.length;
			template.end = i;
		}
	};
	// A one-character punctuation token at i, past it.
	const mark = (value: string): void => {
		from = i;
		const token = tokens[push("punct", value)];
		i++;
		if (token !== undefined) token.end = i;
	};
	// Past text[i, end), which a line break in it marks for the token after it.
	const skip = (end: number): void => {
		if (LINE_BREAK.test(text.slice(i, end))) line = true;
		i = end;
	};
	// Past the blanks and comments in a JSX start or end tag.
	const tagBlank = (): void => skip(afterBlanks(text, i));
	const jsxName = (): string | null => {
		const name = text.slice(i, nameEnd(text, i, true));
		i += name.length;
		return name === "" ? null : name;
	};
	// A start tag's < and name, or a fragment's <>, at i.
	const startTag = (frame: JsxFrame): boolean => {
		i++;
		tagBlank();
		if (text[i] === ">") {
			i++;
			frame.open.push("");
			return true;
		}
		const name = jsxName();
		if (name === null) return false;
		frame.open.push(name);
		frame.tag = true;
		return true;
	};
	// Reads JSX from i: tags, attributes and text, up to a { } expression, whose code comes next
	// ("code"), or the element's end ("done"); "bad" for a form it can't read or the text's end.
	const readJsx = (frame: JsxFrame): "code" | "done" | "bad" => {
		const expression = (): "code" => {
			mark("{");
			frame.braces = 0;
			return "code";
		};
		for (;;) {
			if (frame.tag) {
				tagBlank();
				const c = text[i] ?? "";
				const closing = c === "/" ? afterBlanks(text, i + 1) : -1;
				if (text[closing] === ">") {
					skip(closing + 1);
					frame.open.pop();
					frame.tag = false;
					if (frame.open.length === 0) return "done";
				} else if (c === ">") {
					i++;
					frame.tag = false;
					frame.own ??= { points: points.length, lineSlash };
				} else if (c === "{") return expression();
				else if (jsxName() === null) {
					// An escape, or a blank before a name's :.
					unread = c === ":" || c === "\\";
					return "bad";
				} else {
					tagBlank();
					if (text[i] !== "=") continue;
					const equals = i++;
					tagBlank();
					const quote = text[i];
					if (quote === "{") return expression();
					if (quote !== '"' && quote !== "'") {
						unread = quote === "<";
						return "bad";
					}
					const end = text.indexOf(quote, i + 1);
					if (end < 0) return "bad";
					// After a comment, tsc reads the string's escapes, and Vite's parser doesn't.
					if (text.slice(equals, i).includes("/") && text.slice(i, end).includes("\\")) {
						unread = true;
						return "bad";
					}
					from = i;
					const value = text.slice(i + 1, end);
					const literal = found.push({ value, kind: null }) - 1;
					const at = push("string", value, literal);
					i = end + 1;
					const string = tokens[at];
					if (string !== undefined) {
						string.after = at + 1;
						string.end = i;
					}
				}
			} else {
				let end = i;
				while (end < text.length && text[end] !== "<" && text[end] !== "{") end++;
				skip(end);
				if (i >= text.length) return "bad";
				if (text[i] === "{") return expression();
				if (text[i + 1] !== "/") {
					if (!startTag(frame)) return "bad";
					continue;
				}
				// tsc reads a <// as a closing tag's </ and a /, Vite's parser as a < and a comment.
				if (text[i + 2] === "/") return "bad";
				i += 2;
				tagBlank();
				const name = text[i] === ">" ? "" : jsxName();
				tagBlank();
				if (name !== frame.open.at(-1) || text[i] !== ">") return "bad";
				i++;
				frame.open.pop();
				if (frame.open.length === 0) return "done";
			}
		}
	};
	// Where the JSX element readJsx read ends: the ) that closes it as one value, or the text left
	// open where it couldn't be read.
	const endJsx = (state: "code" | "done" | "bad"): void => {
		if (state === "bad") {
			// The element stays open, and so does the text.
			i = text.length;
		} else if (state === "done") {
			frames.pop();
			parens.pop();
			from = i;
			const close = tokens[push("punct", ")")];
			if (close !== undefined) close.end = i;
		}
	};
	// The token before i, past a run of ! on its line, which asserts the value before it, or the word as
	// a name, or starts an operand: what comes after it is read as after the token.
	const beforeBangs = (): number => {
		let asserted = tokens.length - 1;
		while (isPunct(tokens[asserted], "!") && !tokens[asserted]?.line) asserted--;
		return asserted;
	};
	// Whether the token before i (beforeBangs) may end a value or not, so that a / or a < at i is read
	// both ways.
	const unsettled = (): boolean => {
		const asserted = beforeBangs();
		const before = tokens[asserted];
		const after =
			isPunct(before, "}") || ["yield", "await", "void"].some((word) => isName(before, word));
		// of in a for head may be its keyword or a name.
		const headed = isName(before, "of") && before?.head === true;
		// A ++ or -- may be a prefix one, or a postfix one after such a token.
		const counted = ["++", "--"].some((mark) => isPunct(before, mark));
		// A > that may close type arguments (f<T> / x, x as T<U> / y) or compare; an arrow's doesn't.
		const typed = isPunct(before, ">") && !isPunct(tokens[asserted - 1], "=");
		return after || headed || counted || typed;
	};
	// Whether a type parameter list starts at the < at i (typeList): never in a .jsx file.
	const listAt = (): boolean | null => options.tsx === true && typeList(text, i);
	// Whether a < at i starts a JSX element: it starts an expression, and a name or > follows it, past
	// blanks and comments; a name with an escape leaves the element unread. It is a place read both
	// ways where the token before doesn't settle it (unsettled), or where a type parameter list may
	// start with the same words.
	const jsxAt = (): boolean => {
		if (options.jsx !== true) return false;
		// A < right after another shifts or starts a type, unless the two before it shift; one after ?.
		// opens type arguments.
		let run = 0;
		while (isPunct(tokens.at(-1 - run), "<") && tokens.at(-1 - run)?.end === i - run) run++;
		if (run % 2 === 1 || memberDot(tokens, tokens.length - 1)) return false;
		const first = text[afterBlanks(text, i + 1)] ?? "";
		if (first !== ">" && first !== "\\" && !isNameStart(first)) return false;
		if (line && mayEndValue(tokens, tokens.length - 1)) lineSlash = true;
		if (endsValue(tokens, tokens.length - 1, true)) return false;
		const list = listAt();
		if (list === true || code.has(i)) return false;
		if (list === false && !unsettled()) return true;
		points.push(i);
		return !flips.has(i);
	};
	while (i < text.length) {
		const c = text[i] ?? "";
		const next = text[i + 1] ?? "";
		const top = frames.at(-1);
		const count = tokens.length;
		from = i;
		if (space.test(c)) {
			if (LINE_BREAK.test(c)) line = true;
			i++;
		} else if (c === "/" && next === "/") {
			const end = lineEnd(text, i);
			const read = directive(text.slice(i, end));
			found.push(...read.found);
			if (read.unread !== null) {
				const tokens = text.slice(i, end).trim();
				directives.push({ call: read.unread, why: "directive", tokens });
			}
			i = end;
		} else if (c === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) unended = true;
			const stop = end < 0 ? text.length : end + 2;
			if (LINE_BREAK.test(text.slice(i, stop))) line = true;
			for (const value of jsdoc(text.slice(i, stop))) found.push({ value, kind: "jsdoc" });
			i = stop;
		} else if (c === "#" && next === "!" && /^\uFEFF*$/.test(text.slice(0, i))) {
			// Node reads a hashbang after byte order marks too.
			i = lineEnd(text, i);
		} else if (c === "}" && top?.kind === "template" && top.braces === 0) {
			i++;
			const template = tokens[top.token];
			const entry = template === undefined ? undefined : found[template.literal];
			if (entry === undefined || templateText(entry)) {
				frames.pop();
				endTemplate(top.token);
			} else push("punct", "${");
		} else if (c === "}" && top?.kind === "jsx" && top.braces === 0) {
			mark("}");
			endJsx(readJsx(top));
		} else if (c === "<" && jsxAt()) {
			const point = listAt() === null ? i : -1;
			const frame: JsxFrame = { kind: "jsx", braces: 0, open: [], tag: false, point };
			const open = tokens[push("punct", "(")];
			if (open !== undefined) open.end = i + 1;
			parens.push({ head: false, loop: false });
			frames.push(frame);
			endJsx(startTag(frame) ? readJsx(frame) : "bad");
		} else if (c === "'" || c === '"') {
			const { value, end } = quoted(text, i);
			const literal = found.push({ value, kind: null }) - 1;
			const token = push("string", value, literal);
			const string = tokens[token];
			if (string !== undefined) string.after = token + 1;
			i = end;
		} else if (c === "`") {
			const entry: Scanned = { value: "", kind: null };
			const literal = found.push(entry) - 1;
			const token = push("string", "", literal);
			i++;
			if (templateText(entry)) {
				const template = tokens[token];
				if (template !== undefined) template.after = token + 1;
			} else {
				frames.push({ kind: "template", token, braces: 0 });
				push("punct", "${");
			}
		} else if (c === "{" || c === "}") {
			if (top !== undefined) top.braces += c === "{" ? 1 : -1;
			push("punct", c);
			i++;
		} else if (c === "/") {
			const regex = endsValue(tokens, tokens.length - 1, true) ? -1 : regexEnd(text, i);
			if (line && mayEndValue(tokens, tokens.length - 1) && regexAt(text, i)) lineSlash = true;
			const either = regex >= 0 && unsettled();
			if (either) points.push(i);
			// After a }, ), ], ++ or --, alone or before a run of !, the slash is refused where a regular
			// expression that compiles could start; after any of them but a } alone, also where the
			// scanner reads one that doesn't.
			const reads = regex >= 0 && !isPunct(tokens.at(-1), "}");
			const before = tokens[beforeBangs()];
			const closes = before?.type === "punct" && UNSETTLED_BEFORE.has(before.value);
			if (closes && (reads || regexAt(text, i))) slashes.push(i);
			const end = either && flips.has(i) ? -1 : regex;
			if (end < 0) {
				push("punct", c);
				i++;
			} else {
				push("value", "/");
				i = end;
			}
		} else if (c === "(") {
			const last = tokens.at(-1);
			const before = tokens.at(-2);
			const keyword =
				last?.type === "name" && !memberDot(tokens, tokens.length - 2) && !isPunct(before, "#")
					? last.value
					: "";
			const loop = keyword === "for" || (keyword === "await" && isName(before, "for"));
			parens.push({ head: loop || STATEMENT_HEADS.has(keyword), loop });
			push("punct", c);
			i++;
		} else if (c === ")") {
			push("punct", c, -1, parens.pop()?.head ?? false);
			i++;
		} else if (text.startsWith("<!--", i) || (text.startsWith("-->", i) && (line || count === 0))) {
			points.push(i);
			if (flips.has(i)) i = lineEnd(text, i);
			else {
				push("punct", c === "<" ? "<" : "--");
				i += c === "<" ? 1 : 2;
			}
		} else if ((c === "+" || c === "-") && next === c) {
			push("punct", c + c);
			i += 2;
		} else if (isNameStart(c) || (c === "\\" && next === "u")) {
			let name = "";
			let j = i;
			while (j < text.length) {
				const d = text[j] ?? "";
				if (d === "\\" && text[j + 1] === "u") {
					const cooked = escaped(text, j);
					name += cooked.text;
					j = cooked.end;
				} else if (isNameStart(d) || digit.test(d)) {
					name += d;
					j++;
				} else break;
			}
			const looping = (name === "of" || name === "in") && parens.at(-1)?.loop === true;
			push("name", name, -1, looping);
			i = j;
		} else if (digit.test(c) || (c === "." && digit.test(next))) {
			let j = i + 1;
			while (/[\w.]/.test(text[j] ?? "")) j++;
			push("value", text.slice(i, j));
			i = j;
		} else if (c === "?" && next === "." && !digit.test(text[i + 2] ?? "")) {
			// a?.b reads as a.b, and a?.(b) or a?.[b] as a(b) or a[b].
			const after = text[i + 2];
			if (after !== "(" && after !== "[") push("punct", ".");
			i += 2;
		} else {
			push("punct", c);
			i++;
		}
		for (const token of tokens.slice(count)) if (token.end < 0) token.end = i;
	}
	// The innermost element left open where a type parameter list may start too. Only the list can be
	// there if no closing tag of the element follows and its own start tag was read right: to its >,
	// or up to what no parser reads there, with no line's start in it that may be read another way.
	const at = frames.findLastIndex((frame) => frame.kind === "jsx" && frame.point >= 0);
	const place = frames[at];
	let failed = -1;
	if (place?.kind === "jsx" && !closedAfter(text, place.point)) {
		const inner = frames.slice(at + 1).some((frame) => frame.kind === "jsx");
		const stopped = place.own === undefined && (unread || inner);
		const own = place.own ?? { points: points.length, lineSlash };
		if (!stopped && !own.lineSlash) {
			failed = place.point;
			points.length = own.points;
		}
	}
	return {
		tokens,
		found,
		open: unended || frames.length > 0 || lineSlash,
		directives,
		points,
		failed,
		slashes,
	};
}

// scan's reading, each place whose JSX element can't be read to its end read as a type parameter list
// instead. The points up to the end of that element's own start tag count too: another reading of one
// may bring the element to its end.
function jsxScan(
	text: string,
	flips: ReadonlySet<number>,
	options: ModuleOptions,
): ReturnType<typeof scan> {
	const code = new Set<number>();
	const points = new Set<number>();
	for (;;) {
		const read = scan(text, flips, options, code);
		for (const point of read.points) points.add(point);
		if (read.failed < 0) {
			return { ...read, points: [...points].filter((point) => !code.has(point)) };
		}
		code.add(read.failed);
	}
}

const isSpace = (value: RunnerExport | undefined): value is { readonly space: RunnerSpace } =>
	typeof value === "object" && value !== null && "space" in value;

// Whether a namespace holds a runner, at any depth.
export function holdsRunner(space: RunnerSpace, seen: Set<RunnerSpace> = new Set()): boolean {
	if (seen.has(space)) return false;
	seen.add(space);
	return [...space.values()].some((value) => !isSpace(value) || holdsRunner(value.space, seen));
}

// Whether a runner may hand a child a value its caller gives: a row with a place (@), exec.ts's child
// call, one of two runners, or a namespace that holds such a one.
function takesValue(value: RunnerExport | undefined, seen: Set<RunnerSpace> = new Set()): boolean {
	if (value === undefined) return false;
	if (value === null || typeof value === "string") return true;
	if (!isSpace(value)) {
		const places = Object.values(value).flat();
		return places.some((place) => typeof place === "string" && place.startsWith("@"));
	}
	if (seen.has(value.space)) return false;
	seen.add(value.space);
	return [...value.space.values()].some((member) => takesValue(member, seen));
}

// The names a value at tokens[at], after any member chain (module.createRequire), is assigned to:
// x = value, and the declared name of const x: Type = value.
function boundNames(tokens: readonly Token[], at: number): string[] {
	let b = at - 1;
	while (memberDot(tokens, b) && tokens[b - 1]?.type === "name") b -= 2;
	if (!isPunct(tokens[b], "=") || isPunct(tokens[b - 1], "=") || isPunct(tokens[b - 1], "!")) {
		return [];
	}
	const names: string[] = [];
	const target = tokens[b - 1];
	if (target?.type === "name") names.push(target.value);
	for (let d = b - 1; d >= 0 && d >= b - 12; d--) {
		const token = tokens[d];
		if (isPunct(token, ";") || isPunct(token, "{") || isPunct(token, "}")) break;
		if (token?.type === "name" && ["const", "let", "var"].includes(token.value)) {
			const declared = tokens[d + 1];
			if (declared?.type === "name") names.push(declared.value);
			break;
		}
	}
	return names;
}

// The name the value at tokens[at], after any member chain, is given to by its declaration, or by an
// assignment that is a statement of its own; null for any other target (a member, a cast name, one
// with a type), and where the assignment's value goes on (y = x = value, f(x = value)).
function assignedName(tokens: readonly Token[], at: number): string | null {
	let equals = at - 1;
	while (memberDot(tokens, equals) && tokens[equals - 1]?.type === "name") equals -= 2;
	if (!isPunct(tokens[equals], "=")) return null;
	const declared = declaredTarget(tokens, equals);
	const target = tokens[declared?.at ?? equals - 1];
	const before = tokens[equals - 2];
	const alone =
		startsStatement(tokens, equals - 1) ||
		isName(before, "else") ||
		(isPunct(before, ")") && before?.head === true);
	return target?.type === "name" && (declared !== null || alone) ? target.value : null;
}

// A block: the braces around a declaration, or the whole file, as token indices.
interface Block {
	readonly start: number;
	readonly end: number;
}

// A binding of a name to a createRequire(…) call: its block, and whether its base is the module's
// own (import.meta.url, import.meta.filename or __filename). One the reader can't place (an
// assignment, var, or a declaration that doesn't start a statement) holds the whole file and has
// no base.
interface MadeBinding extends Block {
	readonly module: boolean;
}

interface Aliases {
	// Names for node:module's createRequire and for require.
	readonly makers: ReadonlySet<string>;
	readonly requires: ReadonlySet<string>;
	// Each name bound to a createRequire(…) call, with its bindings.
	readonly made: ReadonlyMap<string, readonly MadeBinding[]>;
	// The blocks of const, let and function declarations that bind require to the file's own value.
	readonly shadows: readonly Block[];
	readonly bases: OwnBases;
	// The names for Vitest's vi and for the thread starts.
	readonly mockers: ReadonlySet<string>;
	readonly workers: ReadonlySet<string>;
	// The createRequire calls (their name's index) whose require a declaration or an assignment binds.
	readonly held: ReadonlySet<number>;
	// The names bound to node:worker_threads, vitest or node:module as a whole (a namespace or default
	// import, or a declared require or import() of it), by the module.
	readonly modules: ReadonlyMap<string, string>;
}

// The modules whose loading members (Worker, vi, createRequire and node:module's loader) the reader
// reads by name, so a name bound to one of them as a whole is a loading name too.
const LOADING_MODULES = new Set(["node:worker_threads", "worker_threads", "vitest"]);
const NODE_MODULE = new Set(["node:module", "module"]);
// node:module's members the reader reads or that load nothing: any other (its loader, register and
// registerHooks among them) can move what a load reaches.
const NODE_MODULE_MEMBERS = new Set([
	...["createRequire", "builtinModules", "isBuiltin", "syncBuiltinESMExports"],
	"stripTypeScriptTypes",
]);

// The names bound to one of LOADING_MODULES or node:module as a whole: import * as x and import x
// from it, and const x = require(…) or await import(…) of it.
function moduleObjects(tokens: readonly Token[]): ReadonlyMap<string, string> {
	const found = new Map<string, string>();
	const named = (at: number): string | null => {
		const token = tokens[at];
		const value = token?.type === "string" && step(tokens, at) === at + 1 ? token.value : "";
		return LOADING_MODULES.has(value) || NODE_MODULE.has(value) ? value : null;
	};
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || memberDot(tokens, k - 1)) continue;
		if (isName(tokens[k + 1], FROM)) {
			const from = named(k + 2);
			const lead = tokens[k - 1];
			const whole = isName(lead, IMPORT) || (isName(lead, "as") && isPunct(tokens[k - 2], "*"));
			if (from !== null && whole) found.set(token.value, from);
		} else if (["const", "let", "var"].some((word) => isName(tokens[k - 1], word))) {
			if (!isPunct(tokens[k + 1], "=")) continue;
			let at = k + 2;
			while (isPunct(tokens[at], "(") || isName(tokens[at], "await")) at++;
			const loader = isName(tokens[at], "require") || isName(tokens[at], IMPORT);
			const from = loader && isPunct(tokens[at + 1], "(") ? named(at + 2) : null;
			if (from !== null && soleEnd(tokens, at + 2) >= 0) found.set(token.value, from);
		}
	}
	return found;
}

// The names a module's own base is read from that the file leaves alone: __filename unless the
// file binds or writes a name so, or holds a with statement, which can stand an object's for it;
// import.meta's url and filename unless the file writes either, or uses import.meta other than
// through a named member. In an ES module, __filename, require and module are globals another
// module may set, so neither __filename nor a bare require is the module's own (commonjs).
interface OwnBases {
	readonly filename: boolean;
	readonly meta: boolean;
	readonly commonjs: boolean;
}

// The operators that assign, as the scanner's one-character punctuation spells them before =.
const ASSIGNING = new Set([
	...["", "+", "-", "*", "/", "%", "&", "|", "^", "**", "<<", ">>", ">>>", "&&", "||", "??"],
]);

// How a name or a member is written: by an operator that assigns, by ++ or --, by delete, as a for
// head's own target, or as a target of a pattern that is assigned or that a for head binds; with the
// target's first and last token, what is written around the name or member among them.
interface Write {
	readonly kind: "assigned" | "updated" | "deleted" | "looped" | "patterned";
	readonly start: number;
	readonly end: number;
}

// How the name or member that ends at tokens[at], its name or its key's ], is written where it
// stands: past the non-null assertions, casts, type arguments and parentheses around it; null where
// it is only read, or where its member chain goes on. A name a declaration's pattern binds isn't
// written, and a value a pattern reads (a default, a computed key) is one only with `loose`.
function writeOf(tokens: readonly Token[], at: number, loose = false): Write | null {
	let start = valueHead(tokens, at);
	let end = at;
	const name = start === at;
	for (;;) {
		end = wrappedEnd(tokens, end);
		const before = tokens[start - 1];
		const next = tokens[end + 1];
		if (goesOn(next)) return null;
		const updated = updates(tokens, start - 1);
		const deletes = !name && isName(before, "delete") && !memberDot(tokens, start - 2);
		const kind = updated ? "updated" : deletes ? "deleted" : writeAfter(tokens, end);
		if (kind !== null) return { kind, start, end };
		const cast = isPunct(before, ">") ? anglePair(tokens, start - 1) : -1;
		if (cast >= 0 && !endsValue(tokens, cast - 1)) start = cast;
		else if (isPunct(before, "(") && isPunct(next, ")") && opensValue(tokens, start - 1)) {
			start--;
			end++;
		} else break;
	}
	if (![",", "}", "]"].some((mark) => isPunct(tokens[end + 1], mark))) return null;
	for (let from = start; ; ) {
		const lead = tokens[from - 1];
		const rest = isPunct(lead, ".") && isPunct(tokens[from - 2], ".");
		const placed = rest || ["[", "{", ",", ":"].some((mark) => isPunct(lead, mark));
		const open = openerBefore(tokens, from);
		if (open < 0 || !(placed || loose)) return null;
		if (isPunct(tokens[open], "(") || blockAt(tokens, open)) return null;
		if (isPunct(tokens[open], "[") && !opensValue(tokens, open)) return null;
		const close = argumentsOf(tokens, open).close;
		if (writeAfter(tokens, close) !== null) {
			const keyword = tokens[open - 1]?.value ?? "";
			return name && DECLARING.has(keyword) ? null : { kind: "patterned", start, end };
		}
		if (isPunct(tokens[close + 1], ":") && !loose) return null;
		from = open;
	}
}

const DECLARING = new Set(["const", "let", "var"]);

// Whether the name or member that ends at tokens[at] is written there (writeOf).
function writtenAt(tokens: readonly Token[], at: number): boolean {
	return writeOf(tokens, at) !== null;
}

// Whether the name at tokens[at] is written past what is written around it, which rebinds leaves out:
// most of its readers skip a name it takes, and the name of such a write must stay a use there.
function writtenPast(tokens: readonly Token[], at: number): boolean {
	const write = writeOf(tokens, at);
	return write !== null && (write.start !== at || write.end !== at);
}

// Whether tokens[at] is a ++ or -- that updates the value after it, not the one before it on its line,
// where the next line starts a statement of its own.
function updates(tokens: readonly Token[], at: number): boolean {
	const token = tokens[at];
	if (!isPunct(token, "++") && !isPunct(token, "--")) return false;
	return token?.line === true || tokens[at + 1]?.line !== true || !endsValue(tokens, at - 1);
}

// Whether the token after a value goes on with its chain: a member of it, a call or a tagged
// template.
const goesOn = (next: Token | undefined): boolean =>
	[".", "[", "("].some((mark) => isPunct(next, mark)) || next?.type === "string";

// Whether the name at tokens[at] only starts a chain, so that an update before it (++x.y, or
// ++x<T>(…).y) writes the chain's last member.
function chained(tokens: readonly Token[], at: number): boolean {
	const next = wrappedEnd(tokens, at) + 1;
	const typed = isPunct(tokens[next], "<") ? anglePair(tokens, next) : -1;
	return goesOn(tokens[next]) || (typed >= 0 && goesOn(tokens[typed + 1]));
}

// The first token of the name, member chain, call or group that ends at tokens[at].
function valueHead(tokens: readonly Token[], at: number): number {
	let k = at;
	for (;;) {
		if (isPunct(tokens[k], "!")) k--;
		else if (isPunct(tokens[k], ")") || isPunct(tokens[k], "]")) {
			const open = matchingOpener(tokens, k);
			const callee = calleeEnd(tokens, open);
			if (open <= 0 || !(endsValue(tokens, callee) || memberBracket(tokens, open)))
				return Math.max(open, 0);
			k = callee;
		} else if (memberDot(tokens, k - 1)) k -= 2;
		else if (isPunct(tokens[k - 1], "#")) k--;
		else return k;
	}
}

// Whether the bracket at tokens[at] may open a value of its own rather than a call or a member of
// the value before it: a line break before it may end a statement there (let a, then (b) = c).
function opensValue(tokens: readonly Token[], at: number): boolean {
	return tokens[at]?.line === true || !endsValue(tokens, calleeEnd(tokens, at));
}

// Whether tokens[at] starts != or !==, which compares: x! = y assigns x past its assertion.
function differs(tokens: readonly Token[], at: number): boolean {
	const next = tokens[at + 1];
	return isPunct(tokens[at], "!") && isPunct(next, "=") && tokens[at]?.end === next?.start;
}

// Whether the type of a cast ends right before tokens[end], where an assignment's operator starts
// (x as T = y): the token before it is the type's then, not the target's.
function castBefore(tokens: readonly Token[], end: number): boolean {
	for (let k = end - 1; k > 0; k--) {
		const token = tokens[k];
		if (token?.type === "punct" && CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (isPunct(token, ";") || (token?.type === "punct" && OPENERS.has(token.value))) break;
		else if (k < end - 1 && (isName(token, "as") || isName(token, "satisfies"))) {
			if (endsValue(tokens, k - 1) && castEnd(tokens, k + 1) === end) return true;
		}
	}
	return false;
}

// The tokens that may follow a target's type arguments, which a < b > c, a comparison, has none of.
const AFTER_TARGET = new Set([",", ";", ")", "]", "}", "=", "as", "satisfies", "of", "in"]);

// The last token of the target whose name or member ends at tokens[at], past the non-null
// assertions, casts and type arguments after it.
function wrappedEnd(tokens: readonly Token[], at: number): number {
	let end = at;
	for (;;) {
		const next = tokens[end + 1];
		if (isPunct(next, "!") && !differs(tokens, end + 1)) end++;
		else if (isName(next, "as") || isName(next, "satisfies")) end = castEnd(tokens, end + 2) - 1;
		else {
			const close = isPunct(next, "<") ? anglePair(tokens, end + 1) : -1;
			const after = tokens[close + 1];
			// a < b >= c compares too.
			const compares = isPunct(after, "=") && after?.start === tokens[close]?.end;
			const ends = after === undefined || after.line || AFTER_TARGET.has(after.value);
			if (close < 0 || !ends || compares || after?.type === "string") return end;
			end = close;
		}
	}
}

// The words a type goes on after, on the next line too.
const TYPE_WORDS = new Set([
	...["keyof", "typeof", "readonly", "unique", "infer", "new", "abstract", "asserts", "is"],
	...["extends", "as", "satisfies"],
]);

// Where a target's cast to the type that starts at tokens[from] ends: at an operator that assigns, a
// for head's of or in, a ++ or --, a comma, a ;, a closing bracket, or a word that starts a line
// after a whole type. Any other token is read as the type's, so that no spelling of a type this
// reader doesn't know hides a write.
function castEnd(tokens: readonly Token[], from: number): number {
	let conditional = false;
	for (let k = from; k < tokens.length; ) {
		const token = tokens[k];
		const last = tokens[k - 1];
		if (token === undefined) break;
		if (token.type !== "punct") {
			const arrow = isPunct(last, ">") && isPunct(tokens[k - 2], "=");
			const whole =
				last?.type === "punct"
					? !arrow && [")", "]", "}", ">"].includes(last.value)
					: !TYPE_WORDS.has(last?.value ?? "") || last?.type === "string";
			const looped = (isName(token, "of") || isName(token, "in")) && !memberDot(tokens, k - 1);
			if (k > from && (looped || (token.line && whole))) return k;
			if (isName(token, "extends")) conditional = true;
			k = step(tokens, k);
		} else if (isPunct(token, "=")) {
			if (!isPunct(tokens[k + 1], ">")) return operatorStart(tokens, from, k);
			k += 2;
		} else if (OPENERS.has(token.value)) k = argumentsOf(tokens, k).close + 1;
		else if (isPunct(token, "<")) {
			const shift = isPunct(tokens[k + 1], "<") && isPunct(tokens[k + 2], "=");
			const close = shift ? -1 : anglePair(tokens, k);
			if (close < 0) return k;
			k = close + 1;
		} else if (CLOSERS.has(token.value) || [",", ";", ">", "++", "--"].includes(token.value)) {
			return k;
		} else if (isPunct(token, ":") && !conditional) return k;
		else k++;
	}
	return tokens.length;
}

// Where the operator that ends at the = at tokens[equals] starts, after a type from tokens[from],
// whose own > may stand before it.
function operatorStart(tokens: readonly Token[], from: number, equals: number): number {
	const mark = (at: number): string => {
		const token = tokens[at];
		return at > from && token?.type === "punct" && token.value !== ">" ? token.value : " ";
	};
	if (ASSIGNING.has(mark(equals - 2) + mark(equals - 1))) return equals - 2;
	return ASSIGNING.has(mark(equals - 1)) ? equals - 1 : equals;
}

// The < or > that the one at tokens[at] pairs with around types, an arrow's > left out; -1 for none.
function anglePair(tokens: readonly Token[], at: number): number {
	const by = isPunct(tokens[at], "<") ? 1 : -1;
	let depth = 0;
	let nested = 0;
	for (let k = at; k >= 0 && k < tokens.length; k += by) {
		const token = tokens[k];
		if (token?.type !== "punct") continue;
		if (OPENERS.has(token.value)) nested += by;
		else if (CLOSERS.has(token.value)) nested -= by;
		else if (nested === 0 && token.value === "<") depth += by;
		else if (nested === 0 && token.value === ">" && !isPunct(tokens[k - 1], "=")) depth -= by;
		if (nested < 0) return -1;
		if (depth === 0) return k;
	}
	return -1;
}

// Whether the value whose as or satisfies is tokens[cast] ends with that cast's type, or with the
// type of a cast after it (endOfType): at tokens[to], past it where a comma in the type's own
// arguments (as Map<string, number>) cut the value off there, or before it where a line starts a
// statement.
function castEnds(tokens: readonly Token[], cast: number, to: number): boolean {
	const end = endOfType(tokens, cast + 1);
	const next = tokens[end];
	if (isName(next, "as") || isName(next, "satisfies")) return castEnds(tokens, end, to);
	if (isName(next, "in") || isName(next, "instanceof")) return false;
	if (end > to) return endsAfter(tokens, end - 1);
	return end === to || (next?.line === true && next.type === "name");
}

// Whether tokens[from, to), after an as or a satisfies, is a type alone, of names, members, unions,
// type arguments and brackets: an operator there means that the value goes on after its type.
function typeAlone(tokens: readonly Token[], from: number, to: number): boolean {
	const operator = topLevel(tokens, from, to, (token, at) => {
		if (token.type === "name") {
			const word = isName(token, "in") || isName(token, "instanceof");
			return word && !memberDot(tokens, at - 1);
		}
		if (token.type !== "punct" || token.value === "." || token.value === ",") return false;
		if (token.value === "<" || token.value === ">") {
			const pair = anglePair(tokens, at);
			return pair < from || pair >= to;
		}
		const next = tokens[at + 1];
		const twice = next?.type === "punct" && next.value === token.value;
		return twice || (token.value !== "|" && token.value !== "&");
	});
	return operator < 0;
}

// What writes the target that ends at tokens[at], by what follows it: an operator that assigns, a ++
// or --, or a for head's of or in; null for anything else.
function writeAfter(
	tokens: readonly Token[],
	at: number,
): "assigned" | "updated" | "looped" | null {
	const next = tokens[at + 1];
	if ((isPunct(next, "++") || isPunct(next, "--")) && next?.line !== true) return "updated";
	if ((isName(next, "of") || isName(next, "in")) && next?.head === true) return "looped";
	let operator = "";
	let k = at + 1;
	for (; k <= at + 3 && /^[-+*/%&|^<>?]$/.test(tokens[k]?.value ?? ""); k++) {
		if (tokens[k]?.type !== "punct") break;
		operator += tokens[k]?.value ?? "";
	}
	const after = tokens[k + 1];
	const assigns =
		isPunct(tokens[k], "=") &&
		!isPunct(after, "=") &&
		!isPunct(after, ">") &&
		ASSIGNING.has(operator);
	return assigns ? "assigned" : null;
}

// The innermost bracket open before tokens[at]; -1 where none is.
function openerBefore(tokens: readonly Token[], at: number): number {
	return (OPENERS_BEFORE.get(tokens) ?? openersBefore(tokens))[at] ?? -1;
}

// Each token's innermost bracket open before it, read as a scan back from it reads it, in one pass:
// an opener just before is the bracket; a closer just before skips back past the bracket it closes
// to the one around that; any other token takes the one before it.
const OPENERS_BEFORE = new WeakMap<readonly Token[], Int32Array>();
function openersBefore(tokens: readonly Token[]): Int32Array {
	const found = new Int32Array(tokens.length + 1).fill(-1);
	for (let at = 1; at <= tokens.length; at++) {
		const token = tokens[at - 1];
		const punct = token?.type === "punct";
		if (punct && OPENERS.has(token.value)) found[at] = at - 1;
		else if (punct && CLOSERS.has(token.value)) {
			const open = found[at - 1] ?? -1;
			found[at] = open < 0 ? -1 : (found[open] ?? -1);
		} else found[at] = found[at - 1] ?? -1;
	}
	OPENERS_BEFORE.set(tokens, found);
	return found;
}

// Whether the name or member at tokens[at] is bound or written there rather than only read: the
// name a declaration or an import clause binds, a parameter, a catch's binding, a name in a pattern
// that is declared or assigned, or one written to. Most readers skip such a name, as they do one in
// a type annotation, so one that only may be bound counts with `wide` alone, for the readers that
// must miss no binding.
function rebinds(tokens: readonly Token[], at: number, wide = false): boolean {
	if (!wide && annotation(tokens, at)) return true;
	const before = tokens[at - 1];
	// A word at the end of the line above is a member's name or one of its own.
	const above = !wide && tokens[at]?.line === true;
	const declares = above ? [] : ["const", "let", "var", "function", "class", IMPORT, "as"];
	if (declares.some((word) => isName(before, word)) || typedLater(tokens, at)) return true;
	const updated = updates(tokens, at - 1);
	if ((updated && !chained(tokens, at)) || writeAfter(tokens, at) !== null) return true;
	if (isPunct(tokens[at + 1], "=") && isPunct(tokens[at + 2], ">")) return true;
	// A parameter's or a pattern's name stands alone: after a bracket, a comma, a key's colon, a
	// rest's dots or a modifier, and before a comma, a bracket's end, a default, a type or a ?. A
	// name in a default value or a member target (x.y in [x.y] = z) binds nothing.
	const rest = isPunct(before, ".") && isPunct(tokens[at - 2], ".") && isPunct(tokens[at - 3], ".");
	const leads = ["(", ",", "[", "{", ":"].some((mark) => isPunct(before, mark));
	if (!(leads || rest || MODIFIERS.has(before?.value ?? "")) || !standsAlone(tokens, at))
		return false;
	let inner = at;
	for (let open = openerBefore(tokens, at); open >= 0; open = openerBefore(tokens, open)) {
		if (!wide && !placedIn(tokens, open, inner)) return false;
		inner = open;
		const close = argumentsOf(tokens, open).close;
		const lead = tokens[open - 1];
		if (isPunct(tokens[close + 1], "=") && isPunct(tokens[close + 2], ">")) return true;
		if (isPunct(tokens[open], "(")) {
			// A function's, a method's or a catch's parameters; not a statement head's parentheses.
			const body = isPunct(tokens[close + 1], "{") && !statementHead(tokens, open);
			if (body && (wide || headed(tokens, open))) return true;
			if (bodyAfter(tokens, close) >= 0) return true;
		} else {
			// A pattern that is declared or assigned, or an import clause's names; an export clause's
			// bind nothing here.
			const declared =
				["const", "let", "var"].some((word) => isName(lead, word)) || typedLater(tokens, open);
			if (declared || writeAfter(tokens, close) !== null) return true;
			const clause = isPunct(lead, ",") ? open - 3 : isName(lead, "type") ? open - 2 : open - 1;
			if (isName(tokens[close + 1], FROM) && isName(tokens[clause], IMPORT)) return true;
		}
	}
	return false;
}

// Whether what follows the name at tokens[at] may follow one a parameter list or a pattern binds.
const standsAlone = (tokens: readonly Token[], at: number): boolean =>
	[",", ")", "]", "}", "=", ":", "?"].some((mark) => isPunct(tokens[at + 1], mark)) ||
	isName(tokens[at + 1], "as");

// Whether tokens[inner], a name or a bracket, stands in the brackets at tokens[open] where an entry
// of a pattern or a parameter list has what it binds: at its start, or past its modifiers, a rest's
// dots or a key and its colon, not in a default, a type, a computed key, a member's key or an
// argument.
function placedIn(tokens: readonly Token[], open: number, inner: number): boolean {
	if (isPunct(tokens[open], "[") && memberBracket(tokens, open)) return false;
	if (angled(tokens, open + 1, inner)) return false;
	const { args } = argumentsOf(tokens, open);
	let at = args.find(([from, to]) => from <= inner && inner < to)?.[0] ?? -1;
	if (isPunct(tokens[at], ".")) at += 3;
	else if (isPunct(tokens[open], "{")) {
		const key = isPunct(tokens[at], "[") ? argumentsOf(tokens, at).close : at;
		if (isPunct(tokens[key + 1], ":")) at = key + 2;
	} else while (at < inner && MODIFIERS.has(tokens[at]?.value ?? "")) at++;
	return at === inner;
}

// Whether tokens[at] stands in type arguments, or type parameters, from tokens[from] on.
const angled = (tokens: readonly Token[], from: number, at: number): boolean =>
	topLevel(tokens, from, at, (token, k) => isPunct(token, "<") && anglePair(tokens, k) > at) >= 0;

// Whether the { after the parentheses at tokens[open], which no if, while or the like heads, starts
// what they head, a function's or a catch's body: not a block on the line after a call, a class's
// body after a call in its head, whose callee may be a member or end in a }, or the block of a for
// await.
function headed(tokens: readonly Token[], open: number): boolean {
	const { close } = argumentsOf(tokens, open);
	const looped = isName(tokens[open - 1], "await") && tokens[close]?.head === true;
	const callee = calleeEnd(tokens, open);
	if (memberDot(tokens, callee - 1) || isPunct(tokens[callee], "}")) return false;
	return tokens[close + 1]?.line !== true && !looped && !classBody(tokens, close + 1);
}

// The marks and words after which a { in a type starts an object type.
const TYPE_LEADS = new Set([":", "|", "&", "<", ",", "=", "?", "extends", "keyof", "readonly"]);

// Whether tokens[at] is the = of an arrow's =>.
const arrowAt = (tokens: readonly Token[], at: number): boolean =>
	isPunct(tokens[at], "=") && isPunct(tokens[at + 1], ">");

// Words that name no parameter and, but for void, no type.
const RESERVED = new Set([...EXPRESSION_KEYWORDS, "function", "class", "super"]);
// The type names that take no type arguments: a < after one compares.
const PLAIN_TYPES = new Set([
	...["any", "unknown", "string", "number", "bigint", "symbol", "boolean", "undefined", "never"],
	...["object", "void", "null", "true", "false", "this"],
]);

// Where the type that starts at tokens[from] ends, as TypeScript reads one; -1 for a form this
// doesn't read. `bound` says it is the type after a conditional type's or an infer's extends, which
// is no conditional type itself.
function endOfType(tokens: readonly Token[], from: number, bound = false): number {
	let k = from;
	if (isName(tokens[k], "abstract") && isName(tokens[k + 1], "new")) k++;
	if (isName(tokens[k], "new")) k++;
	if (isPunct(tokens[k], "<")) k = typeArgumentsEnd(tokens, k) + 1;
	if (k > from ? isPunct(tokens[k], "(") : functionTypeAt(tokens, k)) {
		const { close } = argumentsOf(tokens, k);
		return arrowAt(tokens, close + 1) ? endOfType(tokens, close + 3, bound) : -1;
	}
	if (k !== from) return -1;
	// A return type may be a predicate: x is T, asserts x or asserts x is T.
	const next = tokens[k + 1];
	const asserts = isName(tokens[k], "asserts") && next?.type === "name" && !next.line;
	if (asserts && !RESERVED.has(next.value)) k++;
	const predicate = tokens[k]?.type === "name" && isName(tokens[k + 1], "is");
	if (predicate && !tokens[k + 1]?.line) return endOfType(tokens, k + 2, bound);
	if (k > from) return k + 1;
	if (isPunct(tokens[k], "|") || isPunct(tokens[k], "&")) k++;
	for (;;) {
		k = typePart(tokens, k, bound);
		if (k < 0) return -1;
		const mark = tokens[k];
		if (!isPunct(mark, "|") && !isPunct(mark, "&")) break;
		if (isPunct(tokens[k + 1], mark?.value ?? "") || isPunct(tokens[k + 1], "=")) break;
		k++;
	}
	if (bound || !isName(tokens[k], "extends") || tokens[k]?.line) return k;
	const asked = endOfType(tokens, k + 1, true);
	if (asked < 0 || !isPunct(tokens[asked], "?")) return -1;
	const yes = endOfType(tokens, asked + 1);
	return yes >= 0 && isPunct(tokens[yes], ":") ? endOfType(tokens, yes + 1) : -1;
}

// Whether the ( at tokens[open] opens a function type's parameters rather than a type in parentheses.
function functionTypeAt(tokens: readonly Token[], open: number): boolean {
	if (!isPunct(tokens[open], "(")) return false;
	const { args, close } = argumentsOf(tokens, open);
	const first = args[0];
	if (first === undefined) return true;
	const kind = parameterKind(tokens, first[0], first[1]);
	return kind === "typed" || (kind === "bare" && (args.length > 1 || arrowAt(tokens, close + 1)));
}

// Where one member of a union or an intersection that starts at tokens[at] ends; -1 for a form this
// doesn't read.
function typePart(tokens: readonly Token[], at: number, bound: boolean): number {
	let k = at;
	while (["keyof", "unique", "readonly"].some((word) => isName(tokens[k], word))) k++;
	if (isName(tokens[k], "infer") && tokens[k + 1]?.type === "name") {
		if (!isName(tokens[k + 2], "extends")) return k + 2;
		const end = endOfType(tokens, k + 3, true);
		return end >= 0 && (bound || !isPunct(tokens[end], "?")) ? end : k + 2;
	}
	const query = isName(tokens[k], "typeof");
	if (query) k++;
	const token = tokens[k];
	let end = -1;
	if (token?.type === "string" && !query) end = step(tokens, k);
	else if (token?.type === "value" && !query) end = digit.test(token.value) ? k + 1 : -1;
	else if (isPunct(token, "-")) end = tokens[k + 1]?.type === "value" ? k + 2 : -1;
	else if (token?.type === "punct" && OPENERS.has(token.value) && !query) {
		end = argumentsOf(tokens, k).close + 1;
	} else if (token?.type === "name") {
		if (RESERVED.has(token.value) && token.value !== "void") return -1;
		const loaded = token.value === IMPORT;
		if (loaded && !isPunct(tokens[k + 1], "(")) return -1;
		end = loaded ? argumentsOf(tokens, k + 1).close + 1 : k + 1;
		while (isPunct(tokens[end], ".") && tokens[end + 1]?.type === "name") end += 2;
		const plain = end === k + 1 && !query && PLAIN_TYPES.has(token.value);
		if (isPunct(tokens[end], "<") && !tokens[end]?.line && !plain) {
			end = typeArgumentsEnd(tokens, end) + 1;
			if (end === 0) return -1;
		}
	}
	while (isPunct(tokens[end], "[") && !tokens[end]?.line) end = argumentsOf(tokens, end).close + 1;
	return end > tokens.length ? -1 : end;
}

// What an entry of a parenthesized list, tokens[from, to), is as a parameter: typed (a: T, a?: T),
// bare (a name or a pattern alone, or with a default), or null where it can be neither.
function parameterKind(
	tokens: readonly Token[],
	from: number,
	to: number,
): "typed" | "bare" | null {
	const start = isPunct(tokens[from], ".") ? from + 3 : from;
	const token = tokens[start];
	let after = start + 1;
	if (isPunct(token, "{") || isPunct(token, "[")) {
		if (!bindingPattern(tokens, start)) return null;
		after = argumentsOf(tokens, start).close + 1;
	} else if (token?.type !== "name" || RESERVED.has(token.value)) return null;
	else if (["null", "true", "false"].includes(token.value)) return null;
	if (isPunct(tokens[after], "?")) after++;
	if (after >= to) return after === to ? "bare" : null;
	if (isPunct(tokens[after], ":")) return "typed";
	const equals = isPunct(tokens[after], "=") && !isPunct(tokens[after + 1], "=");
	return equals && !arrowAt(tokens, after) ? "bare" : null;
}

// Whether the bracket at tokens[open] holds what a pattern may: names, patterns and their defaults,
// with a key before each in braces.
function bindingPattern(tokens: readonly Token[], open: number): boolean {
	return argumentsOf(tokens, open).args.every(([from, to]) => {
		if (from === to) return isPunct(tokens[open], "[");
		let start = from;
		if (isPunct(tokens[open], "{") && !isPunct(tokens[from], ".")) {
			const key = isPunct(tokens[from], "[") ? argumentsOf(tokens, from).close : from;
			if (isPunct(tokens[key + 1], ":")) start = key + 2;
		}
		return parameterKind(tokens, start, to) === "bare";
	});
}

// The ) of each parameter list that a return type follows, read once for each token list. A
// conditional's or a case's : may follow a ) too (c ? f(1) : x, case f(1): x), and a : answers the last
// ? or case at its level that waits for one. Where any waits, the ) ends a parameter list only if
// function or a parameter's type says so, or an arrow follows its return type with a : after it for
// each that waits.
const RETURN_LISTS = new WeakMap<readonly Token[], ReadonlySet<number>>();
function returnLists(tokens: readonly Token[]): ReadonlySet<number> {
	const known = RETURN_LISTS.get(tokens);
	if (known !== undefined) return known;
	const asked = new Map<string, boolean>();
	const ends = (close: number, owed: number): boolean => {
		const key = `${close} ${owed}`;
		let list = asked.get(key);
		if (list === undefined) {
			const open = openerBefore(tokens, close);
			const kinds = argumentsOf(tokens, open).args.map(([s, e]) => parameterKind(tokens, s, e));
			// An optional method's own () after its ?; a JSX element's ) has no width.
			const width = (tokens[close]?.end ?? 0) - (tokens[close]?.start ?? 0);
			const empty = kinds.length === 0 && width > 0 && isPunct(tokens[open - 1], "?");
			list = owed === 0 || empty || functionLed(tokens, open) || kinds.includes("typed");
			if (!list && !kinds.includes(null) && arrowLed(tokens, open)) {
				list = arrowColons(close + 2, owed) >= owed;
			}
			asked.set(key, list);
		}
		return list;
	};
	// How many : that nothing in its value asks for follow the arrow after the return type at
	// tokens[from], counted up to owed; -1 where no arrow follows one.
	const arrowColons = (from: number, owed: number): number => {
		const arrow = endOfType(tokens, from);
		if (arrow < 0 || !arrowAt(tokens, arrow)) return -1;
		let colons = 0;
		let inner = 0;
		for (let k = arrow + 2; k < tokens.length && colons < owed; k = step(tokens, k)) {
			const token = tokens[k];
			if (token?.type !== "punct") {
				if (k > arrow + 2 && startsAnew(tokens, k)) break;
			} else if (OPENERS.has(token.value)) k = argumentsOf(tokens, k).close;
			else if (CLOSERS.has(token.value) || token.value === ";" || token.value === ",") break;
			else if (token.value === "<") {
				const end = typeArgumentsEnd(tokens, k);
				if (end > 0 && topLevel(tokens, k + 1, end, (at) => isPunct(at, ":")) < 0) k = end;
			} else if (conditional(tokens, token, k)) inner++;
			else if (token.value === ":") {
				if (isPunct(tokens[k - 1], ")") && ends(k - 1, owed - colons + inner)) {
					k = Math.max(k, endOfType(tokens, k + 1) - 1);
				} else if (inner > 0) inner--;
				else colons++;
			}
		}
		return colons;
	};
	const lists = new Set<number>();
	// For each bracket open, how many ? and case at its level wait, and where a return type there ends.
	const levels = [{ owed: 0, type: 0 }];
	for (const [k, token] of tokens.entries()) {
		const level = levels.at(-1) ?? { owed: 0, type: 0 };
		if (isName(token, "case") && switchLed(tokens, openerBefore(tokens, k))) level.owed++;
		if (token.type !== "punct") continue;
		if (OPENERS.has(token.value)) levels.push({ owed: 0, type: 0 });
		else if (CLOSERS.has(token.value)) {
			if (levels.length > 1) levels.pop();
		} else if (token.value === ";") level.owed = 0;
		else if (conditional(tokens, token, k)) {
			if (!optionalMark(tokens, k)) level.owed++;
		} else if (token.value === ":") {
			const list = isPunct(tokens[k - 1], ")") && k >= level.type && ends(k - 1, level.owed);
			if (list) {
				lists.add(k - 1);
				level.type = endOfType(tokens, k + 1);
			}
			// An optional method's ? is its own: { run?(a: T): U }.
			const optional = list && isPunct(tokens[openerBefore(tokens, k - 1) - 1], "?");
			const own = optional && !arrowAt(tokens, level.type);
			if (level.owed > 0 && (!list || own)) level.owed--;
		}
	}
	RETURN_LISTS.set(tokens, lists);
	return lists;
}

// Whether the ? at tokens[at] marks an optional name (a?: T, b?), or a class's optional method or
// field with no type and no ; after it.
function optionalMark(tokens: readonly Token[], at: number): boolean {
	const next = tokens[at + 1];
	if (next === undefined) return true;
	if (next.type === "punct" && [":", ",", ";", "=", ")", "]", "}"].includes(next.value))
		return true;
	if (!isPunct(next, "(") && !isPunct(next, "<") && !next.line) return false;
	const lead = tokens[at - 2];
	const typed = isPunct(lead, ">") && typeArgumentsStart(tokens, at - 2) >= 0;
	const starts =
		[";", "{", "}"].some((mark) => isPunct(lead, mark)) ||
		MEMBER_MODIFIERS.has(lead?.value ?? "") ||
		(tokens[at - 1]?.line === true &&
			(startsAnew(tokens, at - 1) ||
				typed ||
				(isPunct(lead, "?") && optionalMark(tokens, at - 2))));
	return starts && classBody(tokens, openerBefore(tokens, at));
}

// Whether the name or value at tokens[at] starts a statement or a clause of its own, not an operand:
// on a line of its own after one that ends a value, or after a }.
function startsAnew(tokens: readonly Token[], at: number): boolean {
	const token = tokens[at];
	const last = tokens[at - 1];
	if (isName(token, "case") || isName(token, "default")) return true;
	const operator = ["in", "instanceof"].some((word) => isName(token, word));
	const cast = !token?.line && ["as", "satisfies"].some((word) => isName(token, word));
	if (operator || cast) return false;
	if (isPunct(last, "}")) return true;
	const label = (isName(last, "await") || isName(last, "yield")) && isPunct(tokens[at + 1], ":");
	return token?.line === true && (endsValue(tokens, at - 1) || label);
}

// Whether the { at tokens[open] opens a switch statement's body.
function switchLed(tokens: readonly Token[], open: number): boolean {
	if (!isPunct(tokens[open], "{") || !isPunct(tokens[open - 1], ")")) return false;
	const lead = openerBefore(tokens, open - 1) - 1;
	return isName(tokens[lead], "switch") && !memberDot(tokens, lead - 1);
}

// Whether function, with any name and type parameters after it, leads the ( at tokens[open].
function functionLed(tokens: readonly Token[], open: number): boolean {
	let lead = open - 1;
	if (isPunct(tokens[lead], ">")) lead = typeArgumentsStart(tokens, lead) - 1;
	if (tokens[lead]?.type === "name" && !isName(tokens[lead], "function")) lead--;
	if (isPunct(tokens[lead], "*")) lead--;
	return isName(tokens[lead], "function") && !memberDot(tokens, lead - 1);
}

// Whether an arrow function's parameters may open at tokens[open] in a conditional's branch or a
// case: where a value starts, after any async and type parameters.
function arrowLed(tokens: readonly Token[], open: number): boolean {
	let lead = open - 1;
	if (isPunct(tokens[lead], ">") && !arrowAt(tokens, lead - 1)) {
		lead = typeArgumentsStart(tokens, lead) - 1;
	}
	if (isName(tokens[lead], "async") && !memberDot(tokens, lead - 1)) lead--;
	const before = tokens[lead - 1];
	if (isPunct(tokens[lead], "="))
		return !["=", "!", "<", ">"].some((mark) => isPunct(before, mark));
	if (isPunct(tokens[lead], "?")) return !isPunct(before, "?");
	if (isPunct(tokens[lead], ":") || arrowAt(tokens, lead - 1)) return true;
	return (
		["case", "yield"].some((word) => isName(tokens[lead], word)) && !memberDot(tokens, lead - 1)
	);
}

// Whether tokens[at] stands in a type alias's type (type Name = …), with a mark that joins it to the
// line before at the start of each later line, so that no statement starts in between.
function aliasType(tokens: readonly Token[], at: number): boolean {
	const joins = (token: Token | undefined): boolean =>
		["=", "?", ":", "|", "&"].some((mark) => isPunct(token, mark));
	for (let k = at; k > 0; k--) {
		if (tokens[k]?.type === "punct" && CLOSERS.has(tokens[k]?.value ?? "")) {
			k = openerBefore(tokens, k);
		} else if (isPunct(tokens[k], ";") || OPENERS.has(tokens[k]?.value ?? "")) return false;
		const token = tokens[k];
		if (token?.line === true && !joins(token) && !joins(tokens[k - 1])) return false;
		if (token?.type !== "name" || !isName(tokens[k - 1], "type") || token.line) continue;
		const equals = isPunct(tokens[k + 1], "<") ? typeArgumentsEnd(tokens, k + 1) + 1 : k + 1;
		if (
			!isPunct(tokens[equals], "=") ||
			["=", ">"].some((mark) => isPunct(tokens[equals + 1], mark))
		)
			continue;
		const lead = tokens[k - 2];
		const led = isName(lead, "export") || isName(lead, "declare");
		return led || tokens[k - 1]?.line === true || startsStatement(tokens, k - 1);
	}
	return false;
}

// Where the body of a function whose parameters close at tokens[close] and which has a return type
// starts: (x: T): U => … or f(x: T): U { … }; -1 where no return type follows the parameters.
function bodyAfter(tokens: readonly Token[], close: number): number {
	if (!returnLists(tokens).has(close)) return -1;
	const type = endOfType(tokens, close + 2);
	if (type >= 0) return arrowAt(tokens, type) || isPunct(tokens[type], "{") ? type : -1;
	let depth = 0;
	for (let k = close + 2; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined || (depth === 0 && isPunct(token, ";"))) return -1;
		if (depth === 0 && isPunct(token, "=") && isPunct(tokens[k + 1], ">")) return k;
		// A { after a type ends the return type; one after :, | or & starts an object type in it.
		if (depth === 0 && isPunct(token, "{") && !TYPE_LEADS.has(tokens[k - 1]?.value ?? "")) return k;
		if (token.type === "punct" && OPENERS.has(token.value)) depth++;
		else if (token.type === "punct" && CLOSERS.has(token.value) && --depth < 0) return -1;
	}
	return -1;
}

// --- a name's own mentions ---

// A name's own mention in the form that binds it, with the block it is sure to bind the name in;
// null where that is none: a signature's parameter, a declare, an import, whose name is a module's, or
// a name that binds in its own expression alone.
interface OwnName {
	readonly scope: Block | null;
}

// The name at tokens[at] where both readings of its form, boundName's and ownBlock's, prove it a
// binding's own, with the part of its block that both give; null for any other mention.
function ownName(tokens: readonly Token[], at: number): OwnName | null {
	const read = boundName(tokens, at);
	if (read === null || read.scope === null) return read;
	const block = ownBlock(tokens, at);
	if (block === null) return null;
	const { start, end } = read.scope;
	return { scope: { start: Math.max(start, block.start), end: Math.min(end, block.end) } };
}

// The name at tokens[at] where its form proves it a binding's own: a declarator's, a function's, a
// class's, an enum's or a namespace's, an import clause's, an arrow's one parameter, or an entry of a
// real parameter list or of a pattern one of those declares. null for any other mention, which may
// read the value or write it: one in a default, a call's argument, a computed key, an assignment's
// target.
function boundName(tokens: readonly Token[], at: number): OwnName | null {
	const keyword = at - 1;
	const next = tokens[at + 1];
	if (importedName(tokens, at) !== null) return { scope: null };
	if (declarationWord(tokens, keyword)) return { scope: declaredIn(tokens, keyword) };
	const made = isName(tokens[keyword], "function") || isName(tokens[keyword], "class");
	if (made && !memberDot(tokens, at - 2) && !isPunct(tokens[at - 2], "#")) {
		if (memberStart(tokens, keyword)) return null;
		let first = keyword;
		while (["async", "abstract", "default", "export"].includes(tokens[first - 1]?.value ?? "")) {
			first--;
		}
		// An overload alone, a function without a body, binds nothing where the code runs.
		const open = isPunct(next, "<") ? typeArgumentsEnd(tokens, at + 1) + 1 : at + 1;
		const bodied = !isPunct(tokens[open], "(") || heldIn(tokens, open, open) !== null;
		// A ; in a loop's head starts no statement.
		const head = isPunct(tokens[openerBefore(tokens, first)], "(");
		if (startsStatement(tokens, first) && !head) {
			return { scope: bodied ? declaredIn(tokens, first) : null };
		}
		return { scope: isName(tokens[keyword], "function") ? heldIn(tokens, open, open) : null };
	}
	const alias = isName(tokens[keyword], "type") && ["=", "<"].some((mark) => isPunct(next, mark));
	if (alias || ownDeclaration(tokens, at))
		return tokens[at]?.line === true ? null : { scope: null };
	const equals = typed(tokens, at + 1);
	const valued = isPunct(tokens[equals], "=") && declaredTarget(tokens, equals)?.at === at;
	const later = valued || laterDeclarators(tokens).bare.has(at) ? declarationOf(tokens, at) : -1;
	if (later >= 0) return { scope: declaredIn(tokens, later) };
	if (arrowAt(tokens, at + 1)) return { scope: heldIn(tokens, at, at) };
	for (let from = at, to = at; ; ) {
		const open = openerBefore(tokens, from);
		if (open < 0 || !entryAt(tokens, open, from, to)) return null;
		if (isPunct(tokens[open], "(")) {
			const listed = typedParameter(tokens, to) || parameterList(tokens, open);
			return listed ? { scope: heldIn(tokens, open, open) } : null;
		}
		if (declarationWord(tokens, open - 1)) return { scope: declaredIn(tokens, open - 1) };
		[from, to] = [open, argumentsOf(tokens, open).close];
		const equals = typed(tokens, to + 1);
		if (isPunct(tokens[equals], "=") && declaredTarget(tokens, equals)?.at === to) {
			const declared = declarationOf(tokens, open);
			return declared < 0 ? null : { scope: declaredIn(tokens, declared) };
		}
	}
}

// The blocks a file's own bindings of `name` are sure to hold in, read once for each token list. One
// whose value starts with a global's name may hold the real one, so it is none of them.
const OWN_BLOCKS = new WeakMap<readonly Token[], Map<string, readonly Block[]>>();
function ownBlocks(tokens: readonly Token[], name: string): readonly Block[] {
	const read = OWN_BLOCKS.get(tokens) ?? new Map<string, readonly Block[]>();
	const known = read.get(name);
	if (known !== undefined) return known;
	const blocks = placesOf(tokens, name).flatMap((at) =>
		GLOBAL_NAMES.has(valueName(tokens, at)) ? [] : (ownName(tokens, at)?.scope ?? []),
	);
	OWN_BLOCKS.set(tokens, read.set(name, blocks));
	return blocks;
}

// Whether tokens[at] stands in a block that a binding of `name` of the file's own holds in.
const ownAt = (tokens: readonly Token[], name: string, at: number): boolean =>
	ownBlocks(tokens, name).some(({ start, end }) => start <= at && at <= end);

// Whether tokens[at] declares the name or the pattern after it: const, var, or a let or a using, each
// of which may be a name itself, right before it on its line; but not as a member's or a field's name
// or in an as const.
function declarationWord(tokens: readonly Token[], at: number): boolean {
	const word = tokens[at];
	const next = tokens[at + 1];
	const soft = isName(word, "let") || (isName(word, "using") && next?.type === "name");
	const hard = isName(word, "const") || isName(word, "var");
	if (!hard && !(soft && next?.line !== true)) return false;
	if (memberStart(tokens, at)) return false;
	return !memberDot(tokens, at - 1) && !["#", "as"].includes(tokens[at - 1]?.value ?? "");
}

// The block a declaration whose keyword is tokens[at] holds in, or a loop's head and its body, a block
// or not; null for a declare, which binds nothing where the code runs.
function declaredIn(tokens: readonly Token[], at: number): Block | null {
	if (isName(tokens[at - 1], "declare")) return null;
	const open = openerBefore(tokens, at);
	if (open < 0) return { start: 0, end: tokens.length };
	const close = argumentsOf(tokens, open).close;
	const loop = isPunct(tokens[open], "(") && tokens[close]?.head === true;
	return { start: open, end: loop ? Math.max(close, statementEnd(tokens, close + 1)) : close };
}

// The const, let or var whose list of declarators tokens[at] stands in at the list's own level, past
// whole type arguments; -1 where none is, or where a < before it may open type arguments, whose
// commas end no declarator.
function declarationOf(tokens: readonly Token[], at: number): number {
	for (let k = at - 1; k >= 0; k--) {
		const token = tokens[k];
		if (declarationWord(tokens, k)) return k;
		if (token?.type !== "punct") continue;
		const pair = token.value === ">" && !isPunct(tokens[k - 1], "=") ? anglePair(tokens, k) : -1;
		if (CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (pair >= 0) k = pair;
		else if (OPENERS.has(token.value) || token.value === "<") return -1;
	}
	return -1;
}

// The function whose parameters start at tokens[start], an arrow's one name or a list's (, from there
// to its body's end, as they hold in its later defaults too; null for a signature, which has no body.
function heldIn(tokens: readonly Token[], start: number, open: number): Block | null {
	const close = isPunct(tokens[open], "(") ? argumentsOf(tokens, open).close : open;
	const body = bodyOf(tokens, close);
	if (body >= 0) return { start, end: argumentsOf(tokens, body).close };
	const typed = bodyAfter(tokens, close);
	const arrow = typed >= 0 ? typed : close + 1;
	return arrowAt(tokens, arrow) ? { start, end: arrowValueEnd(tokens, start, arrow + 2) } : null;
}

// The import clause that binds the name at tokens[at]: its from, and whether it takes a type alone;
// null for any other name.
function importedName(
	tokens: readonly Token[],
	at: number,
): { readonly from: number; readonly type: boolean } | null {
	const listed = (token: Token | undefined): boolean =>
		token?.type === "punct"
			? [",", "*", "{", "}"].includes(token.value)
			: token?.type === "name" || token?.type === "string";
	let start = at - 1;
	while (listed(tokens[start]) && !isName(tokens[start], IMPORT)) start--;
	const from = isName(tokens[start], IMPORT) ? clauseFrom(tokens, start) : -1;
	if (from <= at) return null;
	const first = isName(tokens[at - 1], "as") ? at - 2 : at;
	const own = isName(tokens[first - 1], "type") && first - 1 !== start + 1;
	return { from, type: own || typeOnly(tokens, start, from + 1) };
}

// Whether tokens[from, to] is the whole target of an entry of the parameter list or the pattern
// whose bracket is tokens[open]: past a rest's dots, a pattern's key and a parameter's modifiers,
// before a comma, the bracket's end, a default or a parameter's type.
function entryAt(tokens: readonly Token[], open: number, from: number, to: number): boolean {
	const listed = isPunct(tokens[open], "(");
	const ends = [",", ")", "]", "}", "="].some((mark) => isPunct(tokens[to + 1], mark));
	if (!ends && !(listed && typedParameter(tokens, to))) return false;
	let at = from;
	if ([1, 2, 3].every((back) => isPunct(tokens[from - back], "."))) at -= 3;
	else if (isPunct(tokens[open], "{") && isPunct(tokens[from - 1], ":")) {
		at -= 2;
		if (isPunct(tokens[at], "]")) at = matchingOpener(tokens, at);
	}
	while (listed && MODIFIERS.has(tokens[at - 1]?.value ?? "")) at--;
	// A comma in type arguments parts no entries: (a: Held<string, process, 1>).
	const around = (token: Token, k: number): boolean =>
		isPunct(token, "<") && anglePair(tokens, k) > at;
	if (topLevel(tokens, open + 1, at, around) >= 0) return false;
	return at - 1 === open || isPunct(tokens[at - 1], ",");
}

// Whether a parameter's type, or its ? alone, follows the parameter that ends at tokens[at], which
// no value in parentheses is followed by.
function typedParameter(tokens: readonly Token[], at: number): boolean {
	if (isPunct(tokens[at + 1], ":")) return true;
	const optional = isPunct(tokens[at + 1], "?");
	return optional && [":", ",", ")"].some((mark) => isPunct(tokens[at + 2], mark));
}

// Whether the ( at tokens[open] opens a real parameter list: an arrow's, one a return type follows, a
// function's, a catch's, or a method's, whose name starts a member of a class or an object literal
// and whose body opens on the line its parameters close on, as a block after a call can't.
function parameterList(tokens: readonly Token[], open: number): boolean {
	const close = argumentsOf(tokens, open).close;
	if (arrowAt(tokens, close + 1) || bodyAfter(tokens, close) >= 0) return true;
	if (functionLed(tokens, open)) return true;
	if (!isPunct(tokens[close + 1], "{") || statementHead(tokens, open)) return false;
	const last = calleeEnd(tokens, open);
	if (isName(tokens[last], "catch") && !memberDot(tokens, last - 1)) return true;
	let first = isPunct(tokens[last], "]") ? matchingOpener(tokens, last) : last;
	if (isPunct(tokens[first - 1], "#")) first--;
	while (isPunct(tokens[first - 1], "*") || MEMBER_MODIFIERS.has(tokens[first - 1]?.value ?? "")) {
		first--;
	}
	if (memberStart(tokens, first)) return true;
	const listed = isPunct(tokens[first - 1], "{") || isPunct(tokens[first - 1], ",");
	return listed && tokens[close + 1]?.line !== true;
}

// Whether tokens[at] starts a member of the class or the enum whose braces hold it, as its name there
// reads nothing: after one of them, a ;, a comma or a modifier, or on a line of its own after a whole
// member.
function memberStart(tokens: readonly Token[], at: number): boolean {
	const open = openerBefore(tokens, at);
	if (!isPunct(tokens[open], "{")) return false;
	const lead = tokens[at - 1];
	const starts =
		["{", "}", ";", ","].some((mark) => isPunct(lead, mark)) ||
		MEMBER_MODIFIERS.has(lead?.value ?? "") ||
		(tokens[at]?.line === true && (endsValue(tokens, at - 1) || annotation(tokens, at - 1)));
	return starts && (isName(tokens[open - 2], "enum") || classBody(tokens, open));
}

// Where the value of the arrow whose parameters start at tokens[start], read from tokens[from], is
// sure to go on to. A function type reads the same, and its result ends before a line that can't go
// on with it, a body's brace, an assignment or the > of type arguments it stands in; one a value is
// cast to, or a signature returns, ends at any operator, as the value's own expression goes on after
// it.
function arrowValueEnd(tokens: readonly Token[], start: number, from: number): number {
	const cast = castArrow(tokens, start);
	let open = 0;
	let k = from;
	for (; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		const last = tokens[k - 1];
		if (token === undefined || (k > from && endsBefore(tokens, k))) break;
		if (token.type !== "punct") {
			const operator = ["in", "instanceof", "of"].some((word) => isName(token, word));
			if (cast && operator) break;
			continue;
		}
		if (OPENERS.has(token.value)) {
			k = argumentsOf(tokens, k).close;
			continue;
		}
		if (CLOSERS.has(token.value) || [";", ",", "${"].includes(token.value)) break;
		const pair = token.value === ">" && !isPunct(last, "=") ? anglePair(tokens, k) : -1;
		if (pair >= 0 && pair < start) break;
		const equals = token.value === "=" && !["=", "!"].some((mark) => isPunct(last, mark));
		if (equals && !isPunct(tokens[k + 1], "=") && !isPunct(tokens[k + 1], ">")) break;
		if (cast && ![".", "!"].includes(token.value)) break;
		if (conditional(tokens, token, k)) open++;
		else if (token.value === ":" && open-- === 0) break;
	}
	return Math.min(k, tokens.length) - 1;
}

// Whether the arrow whose parameters start at tokens[start] may be a type a value is cast to, or
// one a signature returns: an as, a satisfies or a parameter list's colon before it at its own
// level.
function castArrow(tokens: readonly Token[], start: number): boolean {
	for (let k = start - 1; k >= 0; k--) {
		const token = tokens[k];
		if (isName(token, "as") || isName(token, "satisfies")) return true;
		if (token?.type !== "punct") continue;
		if (CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (OPENERS.has(token.value) || [";", ",", "${"].includes(token.value)) return false;
		else if (token.value === ":" && isPunct(tokens[k - 1], ")")) return true;
	}
	return false;
}

// Whether the value or type before tokens[k] may end there: a whole one, before a brace or a line
// that can't go on with it.
function endsBefore(tokens: readonly Token[], k: number): boolean {
	const type = isPunct(tokens[k - 1], ">") && !arrowAt(tokens, k - 2);
	if (!type && !mayEndValue(tokens, k - 1)) return false;
	const goesOn = [".", "?", ":", "&", "|"].some((mark) => isPunct(tokens[k], mark));
	return isPunct(tokens[k], "{") || (tokens[k]?.line === true && !goesOn);
}

// The last token the statement that starts at tokens[from] is sure to go on to: a block's }; the
// end of a label's statement, of the body after a head (for, while, if or with) or of an else's; and
// for any other statement the last before a ;, a block or a line that can't go on with it.
function statementEnd(tokens: readonly Token[], from: number): number {
	if (isPunct(tokens[from], "{")) return argumentsOf(tokens, from).close;
	if (tokens[from]?.type === "name" && isPunct(tokens[from + 1], ":")) {
		return statementEnd(tokens, from + 2);
	}
	const open = isName(tokens[from + 1], "await") ? from + 2 : from + 1;
	const close = isPunct(tokens[open], "(") ? argumentsOf(tokens, open).close : -1;
	if (tokens[close]?.head === true) {
		const end = statementEnd(tokens, close + 1);
		const next = isPunct(tokens[end + 1], ";") ? end + 2 : end + 1;
		const branches = isName(tokens[from], "if") && isName(tokens[next], "else");
		return branches ? statementEnd(tokens, next + 1) : end;
	}
	let k = from;
	for (; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (k > from && endsBefore(tokens, k)) break;
		if (token?.type !== "punct") continue;
		if (CLOSERS.has(token.value) || token.value === ";") break;
		if (OPENERS.has(token.value)) k = argumentsOf(tokens, k).close;
	}
	return Math.min(k, tokens.length) - 1;
}

// Whether the name at tokens[at] stands as a type: after an as or satisfies that casts the value
// before it, or in an annotation.
function typeName(tokens: readonly Token[], at: number): boolean {
	const before = tokens[at - 1];
	if (!isName(before, "as") && !isName(before, "satisfies")) return annotation(tokens, at);
	if (before?.line === true) return false;
	if (!isPunct(tokens[at - 2], "*")) return wholeAt(tokens, at - 2) || annotation(tokens, at - 2);
	const lead = tokens[at - 3];
	return isPunct(lead, ",") || [IMPORT, "export", "type"].some((word) => isName(lead, word));
}

// Whether tokens[at] is sure to end a value: a token endsValue takes but a word that declares, or an
// object's }.
function wholeAt(tokens: readonly Token[], at: number): boolean {
	const declares = ["const", "let", "var"].some((word) => isName(tokens[at], word));
	if (isPunct(tokens[at], "}")) return objectAt(tokens, matchingOpener(tokens, at));
	return endsValue(tokens, at) && (!declares || memberDot(tokens, at - 1));
}

function ownBases(tokens: readonly Token[], found: readonly Scanned[], esm: boolean): OwnBases {
	let filename = !esm;
	let meta = true;
	// A string that names __filename (Reflect.set's key, eval's code) and a file that calls eval may
	// write it, and so may another object's __filename or a key so named (globalThis.__filename,
	// Object.assign(globalThis, { __filename })).
	if (found.some(({ value }) => value.includes("__filename"))) filename = false;
	for (const [k, token] of tokens.entries()) {
		const owned = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#");
		if (isName(token, "eval") && !owned) filename = false;
		if (isName(token, "__filename") && (owned || keyed(tokens, k))) filename = false;
		if (token.type !== "name" || owned) continue;
		if (token.value === "with" && isPunct(tokens[k + 1], "(")) filename = false;
		if (token.value === "__filename" && (rebinds(tokens, k, true) || writtenPast(tokens, k)))
			filename = false;
		if (token.value === IMPORT && isPunct(tokens[k + 1], ".") && isName(tokens[k + 2], "meta")) {
			const member = tokens[k + 4];
			if (!isPunct(tokens[k + 3], ".") || member?.type !== "name") meta = false;
			else if (["url", "filename"].includes(member.value) && memberWritten(tokens, k + 4))
				meta = false;
		}
	}
	return { filename, meta, commonjs: !esm };
}

// Whether the name at tokens[at] is an object's key: followed by :, or alone between { or , and
// } or , as a shorthand; an import clause's names bind instead.
function keyed(tokens: readonly Token[], at: number): boolean {
	if (isPunct(tokens[at + 1], ":")) return !branched(tokens, at);
	if (imported(tokens, at)) return false;
	const lead = isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",");
	return lead && (isPunct(tokens[at + 1], "}") || isPunct(tokens[at + 1], ","));
}

// Whether the name at tokens[at] ends a conditional's first branch: a conditional's ? stands before
// it at its own level, past any brackets, with no opener, comma or ; between them. An optional
// member's ? (a?: T) is no conditional's.
function branched(tokens: readonly Token[], at: number): boolean {
	for (let k = at - 1; k >= 0; k--) {
		const token = tokens[k];
		if (token === undefined || token.type !== "punct") continue;
		if (CLOSERS.has(token.value)) {
			k = matchingOpener(tokens, k);
			continue;
		}
		if (token.value === ">" && !arrowAt(tokens, k - 1)) {
			// A comma in type arguments ends no value.
			const pair = anglePair(tokens, k);
			if (pair >= 0) k = pair;
			continue;
		}
		if (OPENERS.has(token.value) || token.value === "," || token.value === ";") return false;
		if (conditional(tokens, token, k) && !isPunct(tokens[k + 1], ":")) return true;
	}
	return false;
}

// Whether tokens[at] starts a statement: after ;, { or }, or at the file's start.
const startsStatement = (tokens: readonly Token[], at: number): boolean =>
	at === 0 ||
	isPunct(tokens[at - 1], ";") ||
	isPunct(tokens[at - 1], "{") ||
	isPunct(tokens[at - 1], "}");

// The braces around tokens[at]; the whole file where none are.
function blockOf(tokens: readonly Token[], at: number): Block {
	const { open, close } = BRACES.get(tokens) ?? bracesOf(tokens);
	const start = open[at] ?? -1;
	return { start: Math.max(start, 0), end: start < 0 ? tokens.length : (close[start] ?? -1) };
}

// Each token's innermost { open before it, -1 where none is, and the } that closes each {, the
// file's end where none does.
interface Braces {
	readonly open: Int32Array;
	readonly close: Int32Array;
}
const BRACES = new WeakMap<readonly Token[], Braces>();
function bracesOf(tokens: readonly Token[]): Braces {
	const open = new Int32Array(tokens.length + 1).fill(-1);
	const close = new Int32Array(tokens.length + 1).fill(tokens.length);
	const around: number[] = [];
	for (let at = 0; at <= tokens.length; at++) {
		open[at] = around.at(-1) ?? -1;
		if (isPunct(tokens[at], "{")) around.push(at);
		else if (isPunct(tokens[at], "}")) close[around.pop() ?? tokens.length] = at;
	}
	const found = { open, close };
	BRACES.set(tokens, found);
	return found;
}

// Whether tokens[start, end) is a module's own base: import.meta.url, import.meta.filename or
// __filename, each where the file leaves it alone (bases).
function ownBase(tokens: readonly Token[], start: number, end: number, bases: OwnBases): boolean {
	const values = tokens.slice(start, end).map((token) => token.value);
	if (tokens.slice(start, end).some((token) => token.type === "string")) return false;
	const text = values.join(" ");
	const meta = text === "import . meta . url" || text === "import . meta . filename";
	return (bases.meta && meta) || (bases.filename && text === "__filename");
}

// The base of the createRequire(…) call whose ( is tokens[open]: whether it is the module's own.
function makerBase(tokens: readonly Token[], open: number, bases: OwnBases): boolean {
	const { args } = argumentsOf(tokens, open);
	const base = args[0];
	return args.length === 1 && base !== undefined && ownBase(tokens, base[0], base[1], bases);
}

// Whether the expression ends after tokens[close]: nothing follows the call that closes there but a
// cast, so a name it is bound to is the require it makes.
function endsAfter(tokens: readonly Token[], close: number): boolean {
	const next = tokens[close + 1];
	if (next === undefined || isName(next, "as") || isName(next, "satisfies")) return true;
	if (next.type === "punct") return [";", ",", ")", "]", "}"].includes(next.value);
	return next.line && next.type === "name";
}

// The maker in a declared value, tokens[start, end): the index of the createRequire name (after
// any member chain) when the value is that call alone; -1 otherwise.
function makerValue(
	tokens: readonly Token[],
	start: number,
	end: number,
	makers: ReadonlySet<string>,
): number {
	// The maker's name opens the value or follows a member's dot at the value's own level, after a
	// name, a call or a parenthesis: require("node:module").createRequire(…).
	const k = topLevel(
		tokens,
		start,
		end,
		(token, at) =>
			token.type === "name" &&
			makers.has(token.value) &&
			isPunct(tokens[at + 1], "(") &&
			(at === start || memberDot(tokens, at - 1)),
	);
	if (k < 0) return -1;
	const { close } = argumentsOf(tokens, k + 1);
	return close + 1 === end || (close + 1 < end && endsAfter(tokens, close)) ? k : -1;
}

function aliases(tokens: readonly Token[], found: readonly Scanned[], esm = false): Aliases {
	const bases = ownBases(tokens, found, esm);
	const makers = new Set(["createRequire"]);
	for (const [k, token] of tokens.entries()) {
		if (!isName(token, "createRequire")) continue;
		const next = tokens[k + 1];
		const renamed = tokens[k + 2];
		if ((isName(next, "as") || isPunct(next, ":")) && renamed?.type === "name") {
			makers.add(renamed.value);
		} else if (!isPunct(next, "(") && endsAfter(tokens, k)) {
			for (const name of boundNames(tokens, k)) makers.add(name);
		}
	}
	const requires = new Set<string>();
	for (const [k, token] of tokens.entries()) {
		const next = tokens[k + 1];
		if (
			isName(token, "require") &&
			!isPunct(next, "(") &&
			!isPunct(next, ".") &&
			endsAfter(tokens, k)
		) {
			for (const name of boundNames(tokens, k)) requires.add(name);
		}
	}
	// Vitest's vi (vitest is the same object) and the thread starts, under the names an import, a
	// pattern or a declaration gives them.
	const mockers = new Set(["vi", "vitest"]);
	const workers = new Set(WORKERS);
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || memberDot(tokens, k - 1)) continue;
		const names = mockers.has(token.value) ? mockers : workers.has(token.value) ? workers : null;
		if (names === null) continue;
		const next = tokens[k + 1];
		const renamed = tokens[k + 2];
		const element =
			(isPunct(tokens[k + 3], ",") || isPunct(tokens[k + 3], "}")) &&
			isPunct(tokens[openerBefore(tokens, k)], "{") &&
			rebinds(tokens, k + 2, true);
		if ((isName(next, "as") || (isPunct(next, ":") && element)) && renamed?.type === "name") {
			names.add(renamed.value);
		} else if (!isPunct(next, "(") && !isPunct(next, ".") && endsAfter(tokens, k)) {
			for (const name of boundNames(tokens, k)) names.add(name);
		}
	}
	const made = new Map<string, MadeBinding[]>();
	const bind = (name: string, binding: MadeBinding): void => {
		made.set(name, [...(made.get(name) ?? []), binding]);
	};
	const whole = { start: 0, end: tokens.length };
	const shadows: Block[] = [];
	// The makers a declaration binds; any other bound maker call is an assignment.
	const declared = new Set<number>();
	for (const [k, token] of tokens.entries()) {
		const keyword = isName(token, "const") || isName(token, "let") || isName(token, "var");
		if (!keyword || memberDot(tokens, k - 1)) continue;
		// A var binds its function, and a declaration that doesn't start a statement may not be one.
		const block = token.value !== "var" && startsStatement(tokens, k) ? blockOf(tokens, k) : null;
		for (let name = k + 1; tokens[name]?.type === "name"; ) {
			const equals = typed(tokens, name + 1);
			if (!isPunct(tokens[equals], "=")) break;
			const end = valueEnd(tokens, equals + 1);
			const value = tokens[name]?.value ?? "";
			const maker = makerValue(tokens, equals + 1, end, makers);
			if (maker >= 0) {
				declared.add(maker);
				const module = block !== null && makerBase(tokens, maker + 1, bases);
				bind(value, { ...(block ?? whole), module });
			} else if (value === "require" && block !== null) shadows.push(block);
			if (!isPunct(tokens[end], ",")) break;
			name = end + 1;
		}
	}
	for (const [k, token] of tokens.entries()) {
		if (
			isName(token, "function") &&
			isName(tokens[k + 1], "require") &&
			startsStatement(tokens, k)
		) {
			shadows.push(blockOf(tokens, k));
		}
		if (!makers.has(token.value) || token.type !== "name" || !isPunct(tokens[k + 1], "(")) continue;
		const close = argumentsOf(tokens, k + 1).close;
		// Called in place, or read through a member such as .resolve.
		const inPlace = isPunct(tokens[close + 1], "(") || isPunct(tokens[close + 1], ".");
		if (declared.has(k) || inPlace || !endsAfter(tokens, close)) continue;
		const name = assignedName(tokens, k);
		if (name === null) continue;
		bind(name, { ...whole, module: false });
		declared.add(k);
	}
	const modules = moduleObjects(tokens);
	return { makers, requires, made, shadows, bases, mockers, workers, held: declared, modules };
}

// What a call of `name` at tokens[at] calls, by the bindings whose blocks hold it, the innermost
// first: the file's own require (own), a require made from the module's own base (module), one
// made from another base, by two bindings or by one the reader can't place (other), Node's
// require (node, for require alone); null for a name nothing makes a require.
function boundAt(
	names: Aliases,
	name: string,
	at: number,
): "own" | "module" | "other" | "node" | null {
	const holds = (block: Block): boolean => block.start <= at && at <= block.end;
	const bindings = names.made.get(name) ?? [];
	const made = bindings.filter(holds);
	const own = name === "require" ? names.shadows.filter(holds) : [];
	const inner = (blocks: readonly Block[]): number =>
		blocks.reduce((start, block) => Math.max(start, block.start), -1);
	if (own.length > 0 && inner(own) > inner(made)) return "own";
	if (made.length === 1) return made[0]?.module === true ? "module" : "other";
	if (made.length > 1 || own.length > 0) return "other";
	if (name === "require") return "node";
	return bindings.length > 0 ? "other" : null;
}

// The name called by the parenthesised call that ends at tokens[close], such as createRequire in
// createRequire(import.meta.url).
function calleeOf(tokens: readonly Token[], close: number): string | null {
	let depth = 0;
	for (let k = close; k >= 0 && k > close - 256; k--) {
		const token = tokens[k];
		if (isPunct(token, ")")) depth++;
		if (isPunct(token, "(")) depth--;
		if (depth === 0) {
			const callee = tokens[k - 1];
			return callee?.type === "name" ? callee.value : null;
		}
	}
	return null;
}

// The bracket that the bracket at tokens[close] closes, of any kind; -1 where none does.
function matchingOpener(tokens: readonly Token[], close: number): number {
	let depth = 0;
	for (let k = close; k >= 0; k--) {
		const token = tokens[k];
		if (token?.type !== "punct") continue;
		if (CLOSERS.has(token.value)) depth++;
		else if (OPENERS.has(token.value) && --depth === 0) return k;
	}
	return -1;
}

// The ( that the ) at tokens[close] closes; -1 where none does.
function openerOf(tokens: readonly Token[], close: number): number {
	let depth = 0;
	for (let k = close; k >= 0; k--) {
		if (isPunct(tokens[k], ")")) depth++;
		else if (isPunct(tokens[k], "(") && --depth === 0) return k;
	}
	return -1;
}

const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);

// The index after tokens[at]: past a template's expressions, as a template counts as one token,
// and past the end for a template the text leaves open.
function step(tokens: readonly Token[], at: number): number {
	const token = tokens[at];
	if (token?.type !== "string") return at + 1;
	return token.after < 0 ? tokens.length : Math.max(token.after, at + 1);
}

// The first index of tokens[start, end), at the range's own bracket level, whose token `takes`
// accepts; -1 for none.
function topLevel(
	tokens: readonly Token[],
	start: number,
	end: number,
	takes: (token: Token, at: number) => boolean,
): number {
	let depth = 0;
	for (let k = start; k < end; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (token.type === "punct" && OPENERS.has(token.value)) depth++;
		else if (token.type === "punct" && CLOSERS.has(token.value)) depth--;
		else if (depth === 0 && takes(token, k)) return k;
	}
	return -1;
}

interface Arguments {
	readonly args: readonly (readonly [number, number])[];
	readonly close: number;
}

// The arguments of the call whose ( is tokens[open], each a [start, end) range of tokens, and the
// index of its ). An empty last argument (a trailing comma) is left out. Each is read once per token
// list, as the checks ask for the same ones many times; no list changes once scan has made it.
const ARGUMENTS = new WeakMap<readonly Token[], Map<number, Arguments>>();
function argumentsOf(tokens: readonly Token[], open: number): Arguments {
	const read = ARGUMENTS.get(tokens) ?? new Map<number, Arguments>();
	const known = read.get(open);
	if (known !== undefined) return known;
	const args: (readonly [number, number])[] = [];
	let depth = 0;
	let start = open + 1;
	let k = open + 1;
	for (; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (token.type === "punct" && OPENERS.has(token.value)) depth++;
		else if (token.type === "punct" && CLOSERS.has(token.value)) {
			if (depth === 0) break;
			depth--;
		} else if (depth === 0 && isPunct(token, ",")) {
			args.push([start, k]);
			start = k + 1;
		}
	}
	if (k > start) args.push([start, k]);
	const found = { args, close: k };
	read.set(open, found);
	ARGUMENTS.set(tokens, read);
	return found;
}

// What an argument, tokens[start, end), can evaluate to: its literals, each read as a specifier
// or, through a URL made from it, as a url value, and whether they place the call.
interface Shape {
	readonly literals: readonly { readonly at: number; readonly url: boolean }[];
	readonly placed: boolean;
	readonly why: UnplacedWhy;
}

const COMPUTED: Shape = { literals: [], placed: false, why: "computed" };
const MIXED: Shape = { literals: [], placed: false, why: "mixed" };

// Whether tokens[start, end) joins a literal to another part with + at its own level.
function joined(tokens: readonly Token[], start: number, end: number): boolean {
	const plus = topLevel(tokens, start, end, (token) => isPunct(token, "+"));
	return plus >= 0 && topLevel(tokens, start, end, (token) => token.type === "string") >= 0;
}

const conditional = (tokens: readonly Token[], token: Token, at: number): boolean =>
	isPunct(token, "?") && !isPunct(tokens[at - 1], "?") && !isPunct(tokens[at + 1], "?");

// The : of the conditional whose ? is tokens[question], within tokens[question + 1, end).
function colonOf(tokens: readonly Token[], question: number, end: number): number {
	let nested = 0;
	return topLevel(tokens, question + 1, end, (token, at) => {
		if (conditional(tokens, token, at)) nested++;
		else if (isPunct(token, ":")) {
			if (nested === 0) return true;
			nested--;
		}
		return false;
	});
}

// An argument's shape, read through parentheses around it and an as or satisfies cast at its own
// level. These place the call: one string literal, or a template with no substitution; a
// conditional whose branches each place it; and a URL made from one (urlShape). Comments make no
// tokens, so a JSDoc cast drops out with them.
function shapeOf(tokens: readonly Token[], start: number, end: number): Shape {
	let from = start;
	let to = end;
	while (isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to - 1) {
		from++;
		to--;
	}
	if (from >= to) return COMPUTED;
	const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
	if (question >= 0) {
		const colon = colonOf(tokens, question, to);
		if (colon < 0) return COMPUTED;
		const yes = shapeOf(tokens, question + 1, colon);
		const no = shapeOf(tokens, colon + 1, to);
		const placed = yes.placed && no.placed;
		return {
			literals: [...yes.literals, ...no.literals],
			placed,
			why: yes.placed ? no.why : yes.why,
		};
	}
	const cast = topLevel(
		tokens,
		from,
		to,
		(token, at) =>
			at > from &&
			(isName(token, "as") || isName(token, "satisfies")) &&
			!memberDot(tokens, at - 1),
	);
	if (cast >= 0) return castEnds(tokens, cast, to) ? shapeOf(tokens, from, cast) : COMPUTED;
	if (tokens[from]?.type === "string" && step(tokens, from) === to) {
		return { literals: [{ at: from, url: false }], placed: to === from + 1, why: "template" };
	}
	return urlShape(tokens, from, to) ?? (joined(tokens, from, to) ? MIXED : COMPUTED);
}

// import.meta.url, exactly, as tokens[start, end).
function moduleBase(tokens: readonly Token[], start: number, end: number): boolean {
	const base = [IMPORT, ".", "meta", ".", "url"];
	return (
		end - start === base.length &&
		base.every(
			(value, k) => tokens[start + k]?.value === value && tokens[start + k]?.type !== "string",
		)
	);
}

// new URL(<argument>, import.meta.url) from tokens[start]: its ) and its argument's shape, each
// literal read as a url value.
function madeUrl(
	tokens: readonly Token[],
	start: number,
): { readonly close: number; readonly shape: Shape } | null {
	if (!isName(tokens[start], "new") || !isName(tokens[start + 1], "URL")) return null;
	if (!isPunct(tokens[start + 2], "(")) return null;
	const { args, close } = argumentsOf(tokens, start + 2);
	const [first, base] = args;
	if (args.length !== 2 || first === undefined || base === undefined) return null;
	if (!moduleBase(tokens, base[0], base[1])) return null;
	const inner = shapeOf(tokens, first[0], first[1]);
	return {
		close,
		shape: { ...inner, literals: inner.literals.map(({ at }) => ({ at, url: true })) },
	};
}

// A URL made from a literal against the module, as tokens[start, end): new URL(…, import.meta.url)
// alone, with .href or .pathname after it, or with fileURLToPath( ) around it, where the file makes
// nothing else of either name.
function urlShape(tokens: readonly Token[], start: number, end: number): Shape | null {
	if (!spelled(tokens, "URL")) return null;
	if (isName(tokens[start], "fileURLToPath") && !memberDot(tokens, start - 1)) {
		if (!isPunct(tokens[start + 1], "(") || !spelled(tokens, "fileURLToPath")) return null;
		const { args, close } = argumentsOf(tokens, start + 1);
		const only = args[0];
		if (close !== end - 1 || args.length !== 1 || only === undefined) return null;
		const url = madeUrl(tokens, only[0]);
		return url !== null && url.close === only[1] - 1 ? url.shape : null;
	}
	const url = madeUrl(tokens, start);
	if (url === null) return null;
	if (url.close === end - 1) return url.shape;
	const property = tokens[url.close + 2];
	const read = isName(property, "href") || isName(property, "pathname");
	return isPunct(tokens[url.close + 1], ".") && read && url.close + 3 === end ? url.shape : null;
}

// A declaration's own specifier: a side-effect import, an import or export with a from clause, and
// import x = require(…), with their type-only forms; null for a literal elsewhere in the statement.
function declarationKind(tokens: readonly Token[], start: number, at: number): LiteralKind | null {
	const first = tokens[start];
	const last = tokens[at - 1];
	if (isName(first, IMPORT) && at === start + 1) return "bare";
	if (isName(last, FROM)) return typeOnly(tokens, start, at) ? "type" : "static";
	if (
		isName(first, IMPORT) &&
		isPunct(last, "(") &&
		isName(tokens[at - 2], "require") &&
		isPunct(tokens[at - 3], "=")
	) {
		if (at === start + 5 && tokens[start + 1]?.type === "name") return "require";
		if (
			at === start + 6 &&
			isName(tokens[start + 1], "type") &&
			tokens[start + 2]?.type === "name"
		) {
			return "type";
		}
	}
	return null;
}

// import type { … }, import type * as x, import type x, export type { … } and export type *: nothing
// loads at runtime. `import type from` and a specifier imports a default binding named type, and
// import { type x } still loads the module.
function typeOnly(tokens: readonly Token[], start: number, at: number): boolean {
	if (!isName(tokens[start + 1], "type")) return false;
	const third = tokens[start + 2];
	if (isPunct(third, "{") || isPunct(third, "*")) return true;
	return isName(tokens[start], IMPORT) && third?.type === "name" && at === start + 4;
}

// A pattern of import.meta.glob, given alone or in an array, with type arguments or not: Vite loads
// every module a pattern matches.
function globPattern(tokens: readonly Token[], at: number): boolean {
	let k = at - 1;
	if (isPunct(tokens[k], ",") || isPunct(tokens[k], "[")) {
		while (isPunct(tokens[k], ",") || tokens[k]?.type === "string") k--;
		if (!isPunct(tokens[k], "[")) return false;
		k--;
	}
	if (!isPunct(tokens[k], "(")) return false;
	k--;
	if (isPunct(tokens[k], ">")) {
		let depth = 0;
		for (; k >= 0 && k > at - 256; k--) {
			if (isPunct(tokens[k], ">")) depth++;
			else if (isPunct(tokens[k], "<") && --depth === 0) break;
		}
		k--;
	}
	return (
		(isName(tokens[k], "glob") || isName(tokens[k], "globEager")) &&
		memberDot(tokens, k - 1) &&
		isName(tokens[k - 2], "meta") &&
		memberDot(tokens, k - 3) &&
		isName(tokens[k - 4], IMPORT)
	);
}

interface Call {
	// The call's first token (its callee, after any owner, call or new before it) and its (.
	readonly start: number;
	readonly open: number;
	readonly kind: LiteralKind;
	// Whether the call loads or resolves what its argument names. createRequire makes a require and
	// new URL a URL; neither loads anything itself.
	readonly loads: boolean;
	// Whether a relative or absolute literal resolves from the module's folder: false for a require
	// made from another base, or bound where the reader can't place it.
	readonly module: boolean;
}

// The < that opens the type arguments whose > is tokens[close]; -1 where none does. An arrow's >
// is no bracket.
function typeArgumentsStart(tokens: readonly Token[], close: number): number {
	if (isPunct(tokens[close - 1], "=")) return -1;
	let depth = 0;
	for (let k = close; k >= 0 && k > close - 256; k--) {
		const token = tokens[k];
		if (isPunct(token, ">") && !isPunct(tokens[k - 1], "=")) depth++;
		else if (isPunct(token, "<") && --depth === 0) return k;
	}
	return -1;
}

// The > that closes the type arguments whose < is tokens[open]; -1 where none does. An arrow's > is
// no bracket.
function typeArgumentsEnd(tokens: readonly Token[], open: number): number {
	let depth = 0;
	for (let k = open; k < tokens.length && k < open + 256; k++) {
		const token = tokens[k];
		if (isPunct(token, "<")) depth++;
		else if (isPunct(token, ">") && !isPunct(tokens[k - 1], "=") && --depth === 0) return k;
	}
	return -1;
}

// The last token of the callee whose call opens at tokens[open], before any type arguments.
function calleeEnd(tokens: readonly Token[], open: number): number {
	const typed = isPunct(tokens[open - 1], ">") ? typeArgumentsStart(tokens, open - 1) : -1;
	return typed > 0 ? typed - 1 : open - 1;
}

// The first token of the callee whose call opens at tokens[open]: before a member chain, a call
// it calls (createRequire(…)(…)) and a new.
function calleeStart(tokens: readonly Token[], open: number): number {
	let k = calleeEnd(tokens, open);
	for (;;) {
		if (isPunct(tokens[k], ")")) {
			const opened = openerOf(tokens, k);
			if (opened < 1) return k;
			k = opened - 1;
		}
		if (!memberDot(tokens, k - 1)) break;
		k -= 2;
	}
	return isName(tokens[k - 1], "new") ? k - 1 : k;
}

// Vitest's calls that load a module or mock it, from the test file's folder.
const MOCKS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]);
// The thread starts that run the file their first argument names, or its text as code.
const WORKERS = new Set(["Worker", "SharedWorker"]);
// The loading calls that take their specifier alone: a second argument to require, a made require
// or a resolve moves where resolution starts (paths, a parent). import() takes import attributes,
// the vi calls a factory or options, and a thread start its options.
const RESOLVED_ALONE = new Set(["require", "create-require", "resolve"]);
// A URL scheme: a letter, then letters, digits, +, . or -, then a colon. One letter is a drive.
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

// The call whose ( is tokens[open], when it loads, resolves or makes something its argument names.
function callAt(tokens: readonly Token[], open: number, names: Aliases): Call | null {
	const end = calleeEnd(tokens, open);
	const callee = tokens[end];
	const call = (kind: LiteralKind, loads = true, module = true): Call => ({
		start: calleeStart(tokens, open),
		open,
		kind,
		loads,
		module,
	});
	// createRequire(…)(…) and createRequire(…).resolve(…): the base of the maker call before it.
	const inPlace = (close: number): boolean | null =>
		names.makers.has(calleeOf(tokens, close) ?? "")
			? makerBase(tokens, openerOf(tokens, close), names.bases)
			: null;
	if (isPunct(callee, ")")) {
		const base = inPlace(end);
		return base === null ? null : call("create-require", true, base);
	}
	if (callee?.type !== "name") return null;
	const member = memberDot(tokens, end - 1);
	const owner = member ? tokens[end - 2] : undefined;
	if (callee.value === IMPORT) return call("dynamic");
	if (callee.value === "resolve" && owner !== undefined) {
		if (isName(owner, "meta") && memberDot(tokens, end - 3) && isName(tokens[end - 4], IMPORT)) {
			return call("resolve");
		}
		if (owner.type === "name" && !memberDot(tokens, end - 3)) {
			const bound = boundAt(names, owner.value, end - 2);
			if (bound === "own") return null;
			// Node's require is a global in an ES module, which any module may set.
			if (bound === "node" && !names.bases.commonjs) return call("resolve", true, false);
			if (bound !== null) return call("resolve", true, bound !== "other");
			if (names.requires.has(owner.value)) return call("resolve", true, names.bases.commonjs);
		}
		if (isPunct(owner, ")")) {
			const base = inPlace(end - 2);
			if (base !== null) return call("resolve", true, base);
		}
	}
	const mocker = owner?.type === "name" && names.mockers.has(owner.value);
	if (mocker && MOCKS.has(callee.value)) return call("mock");
	if (names.workers.has(callee.value) && isName(tokens[calleeStart(tokens, open)], "new")) {
		return call("worker");
	}
	if (callee.value === "require" && member && !names.bases.commonjs) {
		return call("require", true, false);
	}
	// module.require resolves from the module, as require does; another object's require (the main
	// module's, or any other module's) from that one's folder.
	if (callee.value === "require" && member) {
		return call("require", true, isName(owner, "module") && !memberDot(tokens, end - 3));
	}
	const bound = boundAt(names, callee.value, end);
	if (bound === "own") return null;
	if (bound === "module" || bound === "other")
		return call("create-require", true, bound === "module");
	if (names.makers.has(callee.value)) return call("create-require", false);
	if (callee.value === "require" || names.requires.has(callee.value)) {
		return call("require", true, names.bases.commonjs);
	}
	if (callee.value === "URL" && isName(tokens[end - 1], "new")) return call("url", false);
	return null;
}

// What a loading name stands for where a use of it is read: Node's require or a name bound to it,
// a made require, createRequire or a name bound to it, module, Vitest's vi, a thread start, eval,
// the Function constructor, and node:module's internal loader.
type LoadingKind =
	| "namespace"
	| "require"
	| "made"
	| "maker"
	| "module"
	| "mocker"
	| "worker"
	| "eval"
	| "function"
	| "internal";

// The members of require, of module and of node:module's Module the reader knows: require's resolve
// and main (its cache holds every loaded module's object, whose loaders it hands on); module's own
// fields and its require. node:module's own loader and its hooks (_load, _resolveFilename,
// register and the like) are none of them.
const REQUIRE_MEMBERS = new Set(["resolve", "main"]);
// The words before a type's or a class's member name.
const MODIFIERS = new Set([
	...["readonly", "public", "private", "protected", "static", "declare", "abstract", "override"],
]);
const MODULE_MEMBERS = new Set([
	...["exports", "id", "filename", "loaded", "parent", "children", "path", "require"],
]);
const INTERNAL_MEMBERS = new Set([
	...["_load", "_resolveFilename", "_compile", "_extensions", "_findPath", "_nodeModulePaths"],
	...["_initPaths", "_preloadModules", "_resolveLookupPaths", "registerHooks", "runMain"],
]);

// What a name at tokens[at] stands for as a loading name, by the file's own bindings; null for any
// other name. A member's name is a thread start, createRequire, vi, a require or node:module's
// internal loader there; a free name is any loading name. The file's own require (a function's) is
// none.
function loadingKind(tokens: readonly Token[], at: number, names: Aliases): LoadingKind | null {
	const name = tokens[at]?.value ?? "";
	const member = memberDot(tokens, at - 1) || isPunct(tokens[at - 1], "#");
	if (member && nodeModuleAt(tokens, at - 2) && !NODE_MODULE_MEMBERS.has(name)) return "internal";
	if (member) {
		if (WORKERS.has(name)) return "worker";
		if (name === "createRequire") return "maker";
		if (name === "vi") return "mocker";
		if (name === "require") return "require";
		return INTERNAL_MEMBERS.has(name) ? "internal" : null;
	}
	if (name === "eval") return "eval";
	if (name === "Function") return "function";
	if (name === "module") return "module";
	if (names.modules.has(name)) return "namespace";
	const bound = names.made.has(name) || name === "require" ? boundAt(names, name, at) : null;
	if (bound === "own") return null;
	if (bound === "module" || bound === "other") return "made";
	if (name === "require" || names.requires.has(name)) return "require";
	if (names.makers.has(name)) return "maker";
	if (names.mockers.has(name)) return "mocker";
	if (names.workers.has(name)) return "worker";
	return null;
}

// Whether the value that ends at tokens[end] is node:module itself: require("node:module") or an
// import() of it, in parentheses or not.
function nodeModuleAt(tokens: readonly Token[], end: number): boolean {
	if (!isPunct(tokens[end], ")")) return false;
	let open = openerOf(tokens, end);
	let close = end;
	while (isPunct(tokens[open + 1], "(") && argumentsOf(tokens, open + 1).close === close - 1) {
		open++;
		close--;
	}
	let at = open + 1;
	if (isName(tokens[at], "await")) at++;
	if (!isName(tokens[at], "require") && !isName(tokens[at], IMPORT)) {
		at = open - 1;
		if (!isName(tokens[at], "require") && !isName(tokens[at], IMPORT)) return false;
	}
	const literal = tokens[at + 2];
	return (
		isPunct(tokens[at + 1], "(") &&
		literal?.type === "string" &&
		NODE_MODULE.has(literal.value) &&
		soleEnd(tokens, at + 2) >= 0
	);
}

// node:module's names an import clause, a re-export or a pattern takes from it that the reader
// doesn't read: import { register } from "node:module", const { _load } = require("node:module").
function nodeModuleNames(text: string, tokens: readonly Token[]): Unplaced[] {
	const found: Unplaced[] = [];
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "string" || !NODE_MODULE.has(token.value)) continue;
		let close = -1;
		if (isName(tokens[k - 1], FROM) && isPunct(tokens[k - 2], "}")) close = k - 2;
		else if (isPunct(tokens[k - 1], "(") && soleEnd(tokens, k) >= 0) {
			let at = k - 2;
			if (!isName(tokens[at], "require") && !isName(tokens[at], IMPORT)) continue;
			if (isName(tokens[at - 1], "await")) at--;
			while (isPunct(tokens[at - 1], "(")) at--;
			if (isPunct(tokens[at - 1], "=") && isPunct(tokens[at - 2], "}")) close = at - 2;
		}
		if (close < 0) continue;
		let depth = 0;
		let open = close;
		for (; open >= 0; open--) {
			if (isPunct(tokens[open], "}")) depth++;
			else if (isPunct(tokens[open], "{") && --depth === 0) break;
		}
		for (let at = open + 1; at < close; at++) {
			const name = tokens[at];
			const leads = isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",");
			if (!leads || name?.type !== "name") continue;
			const own = isName(name, "type") && tokens[at + 1]?.type === "name" ? tokens[at + 1] : name;
			if (own !== undefined && !NODE_MODULE_MEMBERS.has(own.value)) {
				found.push({
					call: own.value,
					why: "unread",
					tokens: rendered(text, tokens, open, close + 1),
				});
			}
		}
	}
	return found;
}

// Vite's module runner runs each module as a function whose parameters are its loaders
// (__vite_ssr_import__, __vite_ssr_dynamic_import__ and the rest), so a name is the only way to
// them; Vitest keeps its mocker and its other state on the global object (__vitest_mocker__ and
// the like). Each loads or mocks a module no reader here follows.
const RUNNER_NAME = /^__vite_ssr_/;
const VITEST_GLOBAL = /^__vitest_[\w$]*__$/;
// The global object's names, and the members that are the global object again.
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "self", "window"]);
const GLOBAL_MEMBERS = new Set([...GLOBAL_OBJECTS, "top", "parent", "frames"]);
// Every object's members that hand it, its prototype or its constructor on, or that read or set one
// of its keys where the readers see no key.
const OBJECT_MEMBERS = new Set([
	...["valueOf", "constructor", "__proto__", "__defineGetter__", "__defineSetter__"],
	...["__lookupGetter__", "__lookupSetter__"],
]);
// The global object's members that run text as code, and OBJECT_MEMBERS.
const GLOBAL_CODE = new Set(["eval", "Function", ...OBJECT_MEMBERS]);
// The calls that take the global object and one key, and read or set that key alone.
const KEYED_CALLS = new Set([
	...["vi.spyOn", "Object.defineProperty", "Object.getOwnPropertyDescriptor", "Reflect.get"],
	...["Reflect.set", "Reflect.has", "Reflect.defineProperty", "Reflect.deleteProperty"],
	"Reflect.getOwnPropertyDescriptor",
]);
// The names the readers take by their spelling alone, each with the modules an import may take it
// from: process, the global object's names, and the helpers whose calls and values they read.
const SPELLED = new Map<string, readonly string[]>([
	...["process", ...GLOBAL_OBJECTS, "String", "Object", "Reflect"].map(
		(name): [string, string[]] => [name, []],
	),
	["vi", ["vitest"]],
	["URL", ["url", "node:url"]],
	["fileURLToPath", ["url", "node:url"]],
	["promisify", ["util", "node:util"]],
	["expect", ["vitest", "@playwright/test"]],
]);

// The names of SPELLED that may stand for something else in a file: those it binds, but by an import
// from one of the name's modules; and those it replaces: set on the global object, stubbed, imported
// from a module it mocks, set on any object where the file has Node copy the built-in modules'
// objects to their exports, or a helper's member it sets, by the helper's name and its own
// (Object.assign).
interface Taken {
	readonly bound: Set<string>;
	readonly replaced: Set<string>;
}
const TAKEN = new WeakMap<readonly Token[], Taken>();
function takenNames(tokens: readonly Token[]): Taken {
	const known = TAKEN.get(tokens);
	if (known !== undefined) return known;
	const taken: Taken = { bound: new Set(), replaced: new Set() };
	TAKEN.set(tokens, taken);
	// The one string tokens[start, end) holds; "" for a value the reader can't read.
	const plain = (range: readonly [number, number] | undefined): string => {
		const [start = 0, end = 0] = range ?? [];
		const token = tokens[start];
		return end === start + 1 && token?.type === "string" ? token.value : "";
	};
	// The names of a built-in module's own that Node may set again from the module's object.
	const synced = tokens.some(({ value }) => value === "syncBuiltinESMExports")
		? ["URL", "fileURLToPath", "promisify"]
		: [];
	// A member the value that ends at tokens[at] has set: of the global object, of a helper, or of what
	// may be a built-in module.
	const set = (at: number, key: string): void => {
		const owner = tokens[ownerEnd(tokens, at)];
		if (globalOwner(tokens, at)) {
			for (const name of key === "" ? SPELLED.keys() : [key]) taken.replaced.add(name);
		} else if (owner?.type === "name" && SPELLED.has(owner.value)) {
			taken.replaced.add(key === "" ? owner.value : `${owner.value}.${key}`);
		} else {
			for (const name of synced) if (key === "" || key === name) taken.replaced.add(name);
		}
	};
	const mocked = new Set<string>();
	for (const [k, token] of tokens.entries()) {
		if (isPunct(token, "[") && memberBracket(tokens, k)) {
			const { close } = argumentsOf(tokens, k);
			if (memberWritten(tokens, close)) set(k - 1, plain([k + 1, close]));
		}
		if (token.type !== "name") continue;
		if (memberDot(tokens, k - 1) && memberWritten(tokens, k)) set(k - 2, token.value);
		if (!isPunct(tokens[k + 1], "(")) continue;
		const callee = `${tokens[k - 2]?.value}.${token.value}`;
		const setter = KEYED_SETTERS.has(callee) || ENVIRONMENT_SETTERS.has(callee);
		if (!setter && !["stubGlobal", "mock", "doMock"].includes(token.value)) continue;
		const [first, second] = argumentsOf(tokens, k + 1).args;
		if (first === undefined) continue;
		if (setter) set(first[1] - 1, plain(second));
		else if (token.value === "stubGlobal") taken.replaced.add(plain(first));
		else if (isName(tokens[first[0]], IMPORT)) mocked.add(plain([first[0] + 2, first[1] - 1]));
		else mocked.add(plain(first));
	}
	for (const [name, modules] of SPELLED) {
		// A type's name binds no value, a field's nothing, and a name an import clause gives another none
		// of its own.
		const sites = bindingSites(tokens, name).filter((at) => {
			const clause = importedName(tokens, at);
			if (clause !== null) return !clause.type && !isName(tokens[at + 1], "as");
			return !typeName(tokens, at) && !memberStart(tokens, at);
		});
		const sources = sites.map((at) => importedFrom(tokens, at));
		const own = sources.every((source) => source !== null && modules.includes(source));
		if (!own) taken.bound.add(name);
		if (sources.some((source) => source !== null && mocked.has(source))) taken.replaced.add(name);
	}
	return taken;
}

// Whether a name of SPELLED is what its spelling says where a file reads it: the global's or its
// module's, by its bare name or, for `member`, as the global object's member.
function spelled(tokens: readonly Token[], name: string, member = false): boolean {
	const { bound, replaced } = takenNames(tokens);
	return !replaced.has(name) && (member || !bound.has(name));
}

// The module an import clause takes the name at tokens[at] from, under its own name; null for any
// other binding.
function importedFrom(tokens: readonly Token[], at: number): string | null {
	const clause = importedName(tokens, at);
	const listed = isPunct(tokens[openerBefore(tokens, at)], "{");
	if (clause === null || !listed || isName(tokens[at - 1], "as")) return null;
	return tokens[clause.from + 1]?.value ?? null;
}

// Past the global object's names that a member chain from tokens[start] starts with
// (globalThis.process); -1 where one of them may stand for something else.
function pastGlobals(tokens: readonly Token[], start: number): number {
	let k = start;
	while (tokens[k]?.type === "name" && GLOBAL_OBJECTS.has(tokens[k]?.value ?? "")) {
		if (!isPunct(tokens[k + 1], ".")) break;
		if (!spelled(tokens, tokens[k]?.value ?? "", k > start)) return -1;
		k += 2;
	}
	return k;
}

// The helper's member called with the ( at tokens[open], as Object.assign; "" for any other callee,
// and for one that may stand for something else.
function helperCall(tokens: readonly Token[], open: number): string {
	const owner = tokens[open - 3];
	const name = tokens[open - 1];
	const called = memberDot(tokens, open - 2) && owner?.type === "name" && name?.type === "name";
	if (!called || memberDot(tokens, open - 4) || isPunct(tokens[open - 4], "#")) return "";
	const callee = `${owner.value}.${name.value}`;
	const own = spelled(tokens, owner.value) && !takenNames(tokens).replaced.has(callee);
	return own ? callee : "";
}

// The runner's loaders and Vitest's globals, each by a name or a whole string, and each use of the
// global object the reader can't read by name: a member by a computed key, the object handed on
// (an argument but a keyed call's first one, an element, a spread, an alias, a returned value) or
// read through reflection, and one of GLOBAL_CODE by any name.
function runnerUses(text: string, tokens: readonly Token[], found: readonly Scanned[]): Unplaced[] {
	const items: Unplaced[] = [];
	const globals = globalPlaces(tokens);
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	for (const [k, token] of tokens.entries()) {
		const word = wordAt(tokens, found, k);
		if (token.type === "name" && RUNNER_NAME.test(token.value)) report(token.value, k);
		else if (word !== null && VITEST_GLOBAL.test(word)) report(word, k);
		else if (globals.has(k) && !globalRead(tokens, found, k)) report(token.value, k);
	}
	return items;
}

// The global object's names, and process, eval and Function: the names a write of which replaces the
// real one.
const GLOBAL_NAMES: ReadonlySet<string> = new Set(["process", ...GLOBAL_CODE, ...GLOBAL_OBJECTS]);

// Each write of a name of GLOBAL_NAMES where the file binds none of its own: it puts another value in
// the real one's place, for every module that reads it by that name.
function globalWrites(text: string, tokens: readonly Token[], names: Aliases): Unplaced[] {
	const own = ownScopes(tokens, names, GLOBAL_NAMES);
	const items: Unplaced[] = [];
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || !GLOBAL_NAMES.has(token.value)) continue;
		if (memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#") || imported(tokens, k)) continue;
		if (own.get(token.value)?.some((block) => block.start <= k && k <= block.end)) continue;
		// A type, a declaration of a loading value, a type alias's name and a class's field write nothing.
		if (annotation(tokens, k) || ownBlock(tokens, k) !== null) continue;
		if (isName(tokens[k - 1], "type") && !token.line) continue;
		if (memberStart(tokens, k)) continue;
		if (writeOf(tokens, k) === null) continue;
		items.push({ call: token.value, why: "unread", tokens: useText(text, tokens, k) });
	}
	return items;
}

// Each place a file reads the global object at (globalAt).
function globalPlaces(tokens: readonly Token[]): ReadonlySet<number> {
	// A name an import clause binds is the module's export, not the global object, in the whole file.
	const imports = new Set(
		tokens.flatMap((token, k) =>
			token.type === "name" &&
			GLOBAL_OBJECTS.has(token.value) &&
			importedName(tokens, k)?.type === false
				? [token.value]
				: [],
		),
	);
	return new Set(tokens.flatMap((_, k) => (globalAt(tokens, k, imports) ? [k] : [])));
}

// Whether tokens[at] is the global object: a free name of GLOBAL_OBJECTS the file doesn't bind
// there, or a member of GLOBAL_MEMBERS of one (globalThis.globalThis, window.top), past the non-null
// assertions, parentheses and casts around it.
function globalAt(tokens: readonly Token[], at: number, imports: ReadonlySet<string>): boolean {
	const token = tokens[at];
	if (token?.type !== "name") return false;
	// A spread's dots (...globalThis) read no member.
	const spread = isPunct(tokens[at - 2], ".");
	if ((isPunct(tokens[at - 1], ".") && !spread) || isPunct(tokens[at - 1], "#")) {
		return GLOBAL_MEMBERS.has(token.value) && globalAt(tokens, ownerEnd(tokens, at - 2), imports);
	}
	if (!GLOBAL_OBJECTS.has(token.value) || imports.has(token.value)) return false;
	if (isName(tokens[at - 1], "declare") && isPunct(tokens[at + 1], "{")) return false;
	const named = ownName(tokens, at) !== null || typeName(tokens, at) || memberStart(tokens, at);
	return !named && !ownAt(tokens, token.value, at);
}

// Whether the value that ends at tokens[at] is only read there: neither it nor a member of it, at
// any depth, by name or by a key, is called, tagged or written, which a typeof or a comparison of
// the result runs first.
function plainRead(tokens: readonly Token[], at: number): boolean {
	for (let k = at; ; ) {
		const next = tokens[k + 1];
		if (callAfter(tokens, k) >= 0 || next?.type === "string" || writtenAt(tokens, k)) return false;
		if (isPunct(next, "!") && !isPunct(tokens[k + 2], "=")) k++;
		else if (isPunct(next, "[")) k = argumentsOf(tokens, k + 1).close;
		else if (!isPunct(next, ".")) return true;
		else if (tokens[k + 2]?.type === "name") k += 2;
		else return false;
	}
}

// Whether one of the operators `words` stands right before tokens[at], and no member of its name that
// ends the line above (x.typeof).
function operandOf(tokens: readonly Token[], at: number, words: readonly string[]): boolean {
	const before = tokens[at - 1];
	const member = memberDot(tokens, at - 2) || isPunct(tokens[at - 2], "#");
	return before?.type === "name" && words.includes(before.value) && !member;
}

// Whether the use of the global object at tokens[at] is one the reader reads: a typeof, a
// comparison or the right of an in, but of a member's call; a key or a type's member, a member by
// name or by one plain string (but GLOBAL_CODE), through a cast in parentheses that group it too,
// and the first argument of a keyed call whose key is one plain string.
function globalRead(tokens: readonly Token[], found: readonly Scanned[], at: number): boolean {
	// The member chain that ends here (window.top) stands where its first name does.
	const start = chainStart(tokens, at);
	const before = tokens[start - 1];
	const next = tokens[at + 1];
	const inert = plainRead(tokens, at);
	if (inert && operandOf(tokens, start, ["typeof", "in", "instanceof"])) return true;
	const equals = isPunct(tokens[start - 2], "=") || differs(tokens, start - 2);
	if (inert && isPunct(before, "=") && equals) return true;
	if (differs(tokens, at + 1) || (isPunct(next, "=") && isPunct(tokens[at + 2], "="))) return true;
	const keyed = isPunct(next, ":") || (isPunct(next, "?") && isPunct(tokens[at + 2], ":"));
	const lead =
		["{", ",", ";", "("].some((mark) => isPunct(before, mark)) ||
		MODIFIERS.has(before?.value ?? "");
	if (keyed && lead && start === at) return true;
	// A member of the value that ends at tokens[end], past a non-null assertion.
	const member = (end: number): boolean => {
		const last = isPunct(tokens[end + 1], "!") && !isPunct(tokens[end + 2], "=") ? end + 1 : end;
		const after = tokens[last + 1];
		const name = tokens[last + 2];
		if (isPunct(after, ".") && name?.type === "name") return !GLOBAL_CODE.has(name.value);
		if (!isPunct(after, "[") || argumentsOf(tokens, last + 1).close !== step(tokens, last + 2)) {
			return false;
		}
		const key = tokens[last + 2]?.type === "string" ? wordAt(tokens, found, last + 2) : null;
		return key !== null && !GLOBAL_CODE.has(key) && !GLOBAL_MEMBERS.has(key);
	};
	if (member(at)) return true;
	// A cast in parentheses that group it, not a call's, whose value goes to the callee.
	const cast = isName(next, "as") || isName(next, "satisfies");
	const grouped = isPunct(before, "(") && !endsValue(tokens, start - 2);
	if (grouped && cast && member(argumentsOf(tokens, start - 1).close)) return true;
	if (start !== at) return false;
	// The first argument of a keyed call: vi.spyOn(globalThis, "fetch").
	const open = at - 1;
	if (!isPunct(before, "(") || !KEYED_CALLS.has(helperCall(tokens, open))) return false;
	const { args } = argumentsOf(tokens, open);
	const [first, second] = args;
	if (first === undefined || second === undefined || first[1] !== at + 1) return false;
	const plain = second[1] === step(tokens, second[0]) && tokens[second[0]]?.type === "string";
	const key = plain ? wordAt(tokens, found, second[0]) : null;
	return key !== null && !GLOBAL_CODE.has(key) && !GLOBAL_MEMBERS.has(key);
}

// node:vm, which compiles and runs text as eval does, and its names that do so on any object.
const VM_MODULES = new Set(["vm", "node:vm"]);
const VM_CODE = new Set([
	...["runInThisContext", "runInContext", "runInNewContext", "Script", "createScript"],
	...["compileFunction", "SourceTextModule"],
]);
// The test environments Vitest has built in, which load nothing of the checkout, and the words by
// which a test file names its environment, which Vitest matches anywhere in the file's text.
export const BUILTIN_ENVIRONMENTS: ReadonlySet<string> = new Set([
	"node",
	"jsdom",
	"happy-dom",
	"edge-runtime",
]);
export const DOCBLOCK_ENVIRONMENT: RegExp = /@(?:vitest|jest)-environment\s+([\w-]+)\b/g;

// Each test environment a module's text names that Vitest doesn't build in. Vitest loads it as
// <root>/<name>, past a package of that name, where root is the folder of the run that takes the
// file (the config's, a project's, or the one Vitest starts in), so no one module the reader can
// follow is the one it loads.
function environmentNames(text: string): Unplaced[] {
	return [...text.matchAll(DOCBLOCK_ENVIRONMENT)].flatMap(([, name = ""]) =>
		BUILTIN_ENVIRONMENTS.has(name)
			? []
			: [{ call: "environment", why: "unread" as const, tokens: name }],
	);
}

// The literal kinds that load a module when code runs, vi.importActual's among them.
const RUNTIME_KINDS = new Set(["static", "bare", "dynamic", "require", "create-require", "mock"]);

// node:vm by any form that loads it (an import or export, require, import(), a made require or
// process.getBuiltinModule), its code-running names as a member of any object or a pattern's name,
// and a .constructor read that is called, constructed or held: anything but its name or a
// comparison, as the Function constructor and its async and generator siblings are reached so. And
// a with statement, whose object's members its body's names read in place of the bindings the
// readers read.
function codeUses(text: string, tokens: readonly Token[], found: readonly Scanned[]): Unplaced[] {
	const items: Unplaced[] = [];
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	for (const [k, token] of tokens.entries()) {
		const entry = token.type === "string" ? found[token.literal] : undefined;
		if (entry !== undefined && VM_MODULES.has(entry.value)) {
			if (RUNTIME_KINDS.has(entry.kind ?? "") || builtinCall(tokens, k)) report("vm", k);
			continue;
		}
		if (withStatement(tokens, k)) report("with", k);
		if (token.type === "name" && token.value !== "constructor" && !VM_CODE.has(token.value))
			continue;
		const name = memberName(tokens, found, k);
		if (name !== null && VM_CODE.has(name)) report(name, k);
		else if (name === "constructor" && !constructorRead(tokens, k)) report(name, k);
	}
	return items;
}

// Whether tokens[at] starts a with statement: with and its parentheses, not a member's name or a
// method's of an object or a class.
function withStatement(tokens: readonly Token[], at: number): boolean {
	if (!isName(tokens[at], "with") || !isPunct(tokens[at + 1], "(")) return false;
	if (memberDot(tokens, at - 1) || isPunct(tokens[at - 1], "#")) return false;
	const open = openerBefore(tokens, at);
	return open < 0 || !isPunct(tokens[open], "{") || holdsStatements(tokens, open);
}

// Whether the { at tokens[open] opens a block, where a with statement may stand: one blockAt takes
// for one, a catch's with no name, one after a label's or a case's colon, or one on a line of its own
// after a statement that ends there with no ;.
function holdsStatements(tokens: readonly Token[], open: number): boolean {
	const before = tokens[open - 1];
	if (blockAt(tokens, open) || isName(before, "catch")) return true;
	if (isPunct(before, ":")) return endsLabel(tokens, open - 1);
	const ended = before?.type !== "punct" || endsValue(tokens, open - 1);
	return ended && tokens[open]?.line === true && !classBody(tokens, open);
}

// Whether the : at tokens[at] ends a label, a case or a default: it stands directly in a block, and
// is no conditional's, nor the one between a declared name and its type.
function endsLabel(tokens: readonly Token[], at: number): boolean {
	const outer = openerBefore(tokens, at);
	if (outer >= 0 && !(isPunct(tokens[outer], "{") && holdsStatements(tokens, outer))) return false;
	// The colons read on the way back whose ? is still to come.
	let colons = 0;
	for (let k = at - 1; k > outer && !isPunct(tokens[k], ";"); k--) {
		const token = tokens[k];
		if (token?.type === "punct" && CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (isPunct(token, "?") && isPunct(tokens[k - 1], "?")) k--;
		else if (isPunct(token, ":")) colons++;
		else if (isPunct(token, "?")) {
			if (colons === 0) return false;
			colons--;
		} else if (isName(token, "case") && !memberDot(tokens, k - 1)) {
			if (colons === 0) return true;
			break;
		}
	}
	const lead = tokens[at - 2];
	const declared = isPunct(lead, ",") || (lead?.type === "name" && DECLARING.has(lead.value));
	return tokens[at - 1]?.type === "name" && !declared;
}

// Node's built-in modules, by the name an import takes without node: (and with it), and the ones
// only node: names.
const BUILTIN_NAMES = new Set([
	...["assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster", "console"],
	...["constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises", "domain"],
	...["events", "fs", "fs/promises", "http", "http2", "https", "inspector", "inspector/promises"],
	...["module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process"],
	...["punycode", "querystring", "readline", "readline/promises", "repl", "stream"],
	...["stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys", "timers"],
	...["timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types", "v8", "vm"],
	...["wasi", "worker_threads", "zlib"],
]);
const PREFIXED_BUILTINS = new Set(["ffi", "sea", "sqlite", "test", "test/reporters"]);

// The built-in a module specifier names, without node:; null for any other specifier.
function builtinOf(value: string): string | null {
	const bare = value.startsWith("node:") ? value.slice("node:".length) : value;
	if (BUILTIN_NAMES.has(bare)) return bare;
	return value.startsWith("node:") && PREFIXED_BUILTINS.has(bare) ? bare : null;
}

// The members of Node's built-ins and of process that the repository's modules use, which the
// reader allows: a census of every module of the repository's branches. A member that runs text or
// loads a file by a path the reader doesn't place is none of them (node:vm, node:repl,
// process.binding and dlopen, inspector's Session, node:test's run, node:module but a placed
// createRequire, v8's flags, node:ffi), and neither is a module no file uses. Any other is refused,
// as a member read by a computed key is; a loading module's member is read by name only.
const BUILTIN_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
	Object.entries({
		assert:
			"AssertionError deepEqual deepStrictEqual equal fail match notEqual ok rejects strict throws",
		"assert/strict":
			"AssertionError deepEqual doesNotMatch doesNotReject doesNotThrow equal fail match notDeepEqual notEqual ok rejects throws",
		async_hooks: "AsyncLocalStorage createHook",
		buffer: "Buffer isUtf8",
		child_process: "ChildProcess exec execFile execFileSync execSync fork spawn spawnSync",
		console: "",
		crypto:
			"constants createCipheriv createDecipheriv createECDH createHash createHmac createPrivateKey createPublicKey createSecretKey ECDH generateKeyPairSync hkdfSync KeyObject randomBytes randomInt randomUUID sign timingSafeEqual verify webcrypto X509Certificate argon2",
		diagnostics_channel: "subscribe unsubscribe",
		dns: "lookup promises",
		"dns/promises": "lookup Resolver",
		events: "addAbortListener EventEmitter getEventListeners once",
		fs: "accessSync appendFileSync BigIntStats chmodSync closeSync constants copyFileSync cpSync createReadStream Dir Dirent existsSync fchmodSync fstatSync fsyncSync globSync linkSync lstatSync mkdirSync mkdtempSync openAsBlob openSync opendirSync promises readdirSync readFileSync readlinkSync readSync realpathSync renameSync rmdirSync rmSync statfsSync Stats statSync symlinkSync truncateSync unlinkSync utimesSync writeFileSync writeSync",
		"fs/promises":
			"access appendFile chmod copyFile cp FileHandle link lstat mkdir mkdtemp open opendir readdir readFile realpath rename rm rmdir stat symlink truncate unlink utimes writeFile",
		http: "Agent ClientRequest createServer IncomingMessage request ServerResponse validateHeaderValue",
		https: "Agent createServer request",
		inspector: "open url",
		module: "builtinModules createRequire isBuiltin stripTypeScriptTypes syncBuiltinESMExports",
		net: "BlockList connect createConnection createServer isIP isIPv4 isIPv6 Server Socket",
		os: "availableParallelism cpus freemem homedir hostname loadavg networkInterfaces platform release tmpdir totalmem userInfo version",
		path: "basename delimiter dirname extname isAbsolute join normalize parse posix relative resolve sep toNamespacedPath win32",
		perf_hooks: "performance",
		process: "env",
		readline: "createInterface",
		sqlite: "DatabaseSync",
		stream: "Duplex PassThrough Readable Writable",
		"stream/consumers": "buffer",
		"stream/promises": "finished",
		"stream/web": "DecompressionStream ReadableStream",
		test: "afterEach beforeEach mock test",
		timers: "clearTimeout setImmediate setTimeout",
		"timers/promises": "scheduler setImmediate setTimeout",
		tls: "connect createSecureContext createServer getCACertificates setDefaultCACertificates TLSSocket",
		url: "domainToASCII fileURLToPath pathToFileURL URL",
		util: "format getSystemErrorName inspect isDeepStrictEqual parseArgs promisify stripVTControlCharacters types",
		"util/types":
			"isArrayBuffer isKeyObject isNativeError isPromise isProxy isSharedArrayBuffer isUint8Array",
		wasi: "WASI",
		worker_threads: "isMainThread parentPort threadId Worker workerData",
		zlib: "brotliCompressSync constants crc32 createGunzip deflateRawSync deflateSync gunzipSync gzipSync inflateRawSync zstdCompressSync zstdDecompressSync",
	}).map(([name, members]) => [name, new Set(members.split(" ").filter(Boolean))]),
);
const PROCESS_MEMBERS = new Set([
	...["arch", "argv", "argv0", "channel", "chdir", "connected", "cpuUsage", "cwd", "disconnect"],
	...["emitWarning", "env", "execArgv", "execPath", "exit", "exitCode", "getActiveResourcesInfo"],
	...["getBuiltinModule", "geteuid", "getuid", "hrtime", "kill", "listeners", "memoryUsage"],
	...["nextTick", "off", "on", "once", "permission", "pid", "platform", "ppid", "release"],
	...["removeListener", "report", "resourceUsage", "send", "stderr", "stdin", "stdout", "umask"],
	...["uptime", "version", "versions", "mainModule", "removeAllListeners", "title"],
]);
// process's calls that return process.
const SELF_CALLS = new Set(["on", "once", "off", "removeListener", "removeAllListeners"]);
// The built-ins whose module object can start code, so it is read by its members alone: one handed
// on whole, or read by a string or computed key, is refused.
const LOADING_BUILTINS = new Set([
	...["child_process", "worker_threads", "module", "inspector", "inspector/promises", "sqlite"],
	...["test", "v8", "ffi", "process", "cluster", "repl", "vm", "wasi"],
]);

// Each use of a built-in module or of process that the reader doesn't allow: a member BUILTIN_MEMBERS
// or PROCESS_MEMBERS doesn't hold, one read by a computed key, a loading module handed on whole or
// read by a string key, node:module's value called or constructed, process.getBuiltinModule but
// with one literal, a call of SELF_CALLS whose value isn't dropped, ShadowRealm by name, the flag
// that turns it on, an extension load or grant of node:sqlite, a stubGlobal but of one plain string
// that is no name of SPELLED, and a mock of node:process.
function builtinRefusals(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): Unplaced[] {
	const items: Unplaced[] = [];
	for (const use of builtinUses(tokens, found)) {
		// node:vm is refused whole, as eval is.
		if (use.module === "vm") continue;
		const allowed =
			use.member === null
				? !LOADING_BUILTINS.has(use.module)
				: use.module === "process"
					? PROCESS_MEMBERS.has(use.member)
					: (BUILTIN_MEMBERS.get(use.module)?.has(use.member) ?? false) &&
						!(use.keyed && LOADING_BUILTINS.has(use.module));
		if (!allowed || handsBack(tokens, use, names)) {
			items.push({
				call: use.member ?? use.module,
				why: "unread",
				tokens: useText(text, tokens, use.at),
			});
		}
	}
	for (const [k, token] of tokens.entries()) {
		const word = wordAt(tokens, found, k) ?? "";
		const shadow = SHADOW_REALM.test(word) || (token.type === "string" && SHADOW_FLAG.test(word));
		const extension = SQLITE_EXTENSION.test(word);
		if (shadow || extension || replacesGlobal(tokens, found, k)) {
			items.push({ call: word, why: "unread", tokens: useText(text, tokens, k) });
		}
	}
	return items;
}

// Whether a use of process calls one of SELF_CALLS, past parentheses, casts and non-null assertions
// around the member, or tags a template with it, other than as a statement that drops its value.
function handsBack(tokens: readonly Token[], use: BuiltinUse, names: Aliases): boolean {
	const { module, member, keyed, start, at } = use;
	if (module !== "process" || !SELF_CALLS.has(member ?? "")) return false;
	const last = keyed ? argumentsOf(tokens, at).close : at;
	const read = unwrapped(tokens, chainStart(tokens, start), last, names);
	const open = callAfter(tokens, read.end);
	if (open < 0) return tokens[read.end + 1]?.type === "string";
	return !dropped(tokens, read.start, argumentsOf(tokens, open).close);
}

// Whether tokens[at] is a stubGlobal or a mock that may replace a name the readers take by its
// spelling: a stubGlobal member but called with one plain string that is none of SPELLED, and a
// mock or doMock of node:process.
function replacesGlobal(tokens: readonly Token[], found: readonly Scanned[], at: number): boolean {
	const name = memberName(tokens, found, at) ?? "";
	if (!["stubGlobal", "mock", "doMock"].includes(name)) return false;
	const open = callAfter(tokens, isPunct(tokens[at + 1], "]") ? at + 1 : at);
	const first = open < 0 ? undefined : argumentsOf(tokens, open).args[0];
	const [start = 0, end = 0] = first ?? [];
	if (name === "stubGlobal") {
		const plain = tokens[start]?.type === "string" && end === step(tokens, start);
		const key = open >= 0 && plain ? wordAt(tokens, found, start) : null;
		return key === null || SPELLED.has(key);
	}
	const value = isName(tokens[start], IMPORT) ? start + 2 : start;
	const module = tokens[value]?.type === "string" ? wordAt(tokens, found, value) : null;
	return first !== undefined && module !== null && builtinOf(module) === "process";
}

// ShadowRealm, which runs text and imports a module in a realm of its own, the flag that turns it
// on, and node:sqlite's extension load and its grant. Patterns, so these sources hold none of them
// as a word.
const SHADOW_REALM = /^ShadowRealm$/;
const SHADOW_FLAG = /--experimental-shadow-realm/;
const SQLITE_EXTENSION = /^(?:load|allow)Extension$/;

// One use of a built-in module or of process: the module, the member read (null for the module
// handed on whole, or called or constructed), whether a string key read it, where, and where the
// value whose member is read starts, which is `at` for any other use.
interface BuiltinUse {
	readonly module: string;
	readonly member: string | null;
	readonly keyed: boolean;
	readonly called: boolean;
	readonly at: number;
	readonly start: number;
}

// A value tokens[from, to] past the parentheses, casts and non-null assertions written around it.
function valueWithin(tokens: readonly Token[], from: number, to: number): [number, number] {
	for (;;) {
		if (isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to) {
			from++;
			to--;
			continue;
		}
		const start = from;
		const cast = topLevel(
			tokens,
			from,
			to + 1,
			(token, at) =>
				at > start &&
				(isName(token, "as") || isName(token, "satisfies")) &&
				!memberDot(tokens, at - 1),
		);
		if (cast > from) to = cast - 1;
		else if (isPunct(tokens[to], "!") && to > from) to--;
		else return [from, to];
	}
}

// The last token of the value whose member a bracket or a dot after tokens[at] reads, past the
// non-null assertions, parentheses and casts around it; -1 for a call's value.
function ownerEnd(tokens: readonly Token[], at: number): number {
	let k = at;
	while (isPunct(tokens[k], "!")) k--;
	if (!isPunct(tokens[k], ")")) return k;
	const open = matchingOpener(tokens, k);
	return open > 0 && endsValue(tokens, open - 1) ? -1 : valueWithin(tokens, open, k)[1];
}

// Whether the value whose member a bracket or a dot after tokens[at] reads is the global object by
// its own name, after a spread's dots too, or a member of GLOBAL_MEMBERS of it (globalThis.self),
// past the non-null assertions, parentheses and casts around each.
function globalOwner(tokens: readonly Token[], at: number): boolean {
	const owner = ownerEnd(tokens, at);
	const token = tokens[owner];
	if (token?.type !== "name") return false;
	if (isPunct(tokens[owner - 1], ".") && !isPunct(tokens[owner - 2], ".")) {
		return GLOBAL_MEMBERS.has(token.value) && globalOwner(tokens, owner - 2);
	}
	return GLOBAL_OBJECTS.has(token.value);
}

// The uses of Node's built-ins and of process in a module: an import clause's or a pattern's names,
// a member of a call that loads one (require, import(), a made require, process.getBuiltinModule,
// vi.importActual) or of a name bound to one as a whole, and such a name or call used otherwise.
// Every mention of such a name counts, above the declaration that binds it too, but one whose form
// proves it a binding's own name (ownName), a key or a type. process.getBuiltinModule but called in
// place, by name, with one literal is a computed use of every built-in. `moduleOf` names the modules
// read (Node's built-ins unless given), and process is read only with the built-ins, whose uses are
// read once for each token list.
const BUILTIN_USES = new WeakMap<readonly Token[], readonly BuiltinUse[]>();
function builtinUses(
	tokens: readonly Token[],
	found: readonly Scanned[],
	moduleOf: (value: string) => string | null = builtinOf,
): readonly BuiltinUse[] {
	const withProcess = moduleOf === builtinOf;
	const known = withProcess ? BUILTIN_USES.get(tokens) : undefined;
	if (known !== undefined) return known;
	const uses: BuiltinUse[] = [];
	// The names bound to a module as a whole, each with the modules and the blocks it holds one in.
	const wholes = new Map<string, { readonly module: string; readonly scope: Block }[]>();
	const whole: Block = { start: 0, end: tokens.length };
	let bound = 0;
	const bind = (name: string, module: string, scope = whole): void => {
		const known = wholes.get(name) ?? [];
		if (known.some((held) => held.module === module && held.scope.start === scope.start)) return;
		wholes.set(name, [...known, { module, scope }]);
		bound++;
	};
	// The module the name at tokens[at] holds there: process where one of them is, or else a loading
	// one, or else the last bound.
	const moduleAt = (name: string, at: number): string | undefined => {
		const held = (wholes.get(name) ?? [])
			.filter(({ scope }) => scope.start <= at && at <= scope.end)
			.map(({ module }) => module);
		return held.find((module) => module === "process") ?? held.find(loadingModule) ?? held.at(-1);
	};
	// Whether tokens[at] is getBuiltinModule, a member called in place with one literal.
	const placedLoad = (at: number): boolean => {
		const literal = tokens[at + 2];
		const called = isPunct(tokens[at - 1], ".") && isPunct(tokens[at + 1], "(");
		const only = literal?.type === "string" && soleEnd(tokens, at + 2) >= 0;
		return called && only && found[literal.literal]?.computed !== true;
	};
	const use = (
		module: string,
		name: string | null,
		at: number,
		keyed = false,
		called = false,
		start = at,
	): void => {
		const loads = module === "process" && name === "getBuiltinModule" && !placedLoad(at);
		uses.push({ module, member: loads ? "[computed]" : name, keyed, called, at, start });
	};
	// What the value that ends at tokens[end] does with the module: a member, a string or computed
	// key, a call or construction, or nothing but being bound or loaded.
	const after = (module: string, start: number, end: number): void => {
		const next = tokens[end + 1];
		// A type query reads the module's types alone, and a typeof one member it doesn't call.
		if (operandOf(tokens, start, ["typeof"]) && plainRead(tokens, end)) return;
		if (isPunct(next, ".") && tokens[end + 2]?.type === "name") {
			use(module, tokens[end + 2]?.value ?? "", end + 2, false, false, start);
			return;
		}
		if (isPunct(next, "[")) {
			const close = argumentsOf(tokens, end + 1).close;
			const key =
				close === step(tokens, end + 2) && tokens[end + 2]?.type === "string"
					? wordAt(tokens, found, end + 2)
					: null;
			use(module, key ?? "[computed]", end + 1, true, false, start);
			return;
		}
		if (isPunct(next, "(") || isName(tokens[start - 1], "new")) {
			use(module, null, start, false, true);
			return;
		}
		// An await of the value gives the value.
		let first = start;
		while (isName(tokens[first - 1], "await")) first--;
		if (
			isPunct(tokens[first - 1], "=") &&
			!isPunct(tokens[first - 2], "=") &&
			!isPunct(tokens[first - 2], "!") &&
			!castBefore(tokens, first - 1)
		) {
			// The name or pattern a declarator binds, past a type annotation, or an assignment's target.
			const declared = declaredTarget(tokens, first - 1);
			const at = declared === null ? first - 2 : declared.at;
			const target = tokens[at];
			// A parameter's default past an object type: (host: { platform: string } = process).
			const typeOpen = isPunct(target, "}") ? matchingOpener(tokens, at) : -1;
			if (declared === null && typeOpen > 0 && isPunct(tokens[typeOpen - 1], ":")) {
				const typedName = tokens[typeOpen - 2];
				if (typedName?.type === "name") bind(typedName.value, module);
				return;
			}
			if (target?.type === "name") {
				// A loading module is followed through a plain const declaration only, and handed on by
				// an exported one.
				const constant = constAt(tokens, first, end);
				if (constant?.exported === true || (constant === null && loadingModule(module))) {
					use(module, null, start);
					return;
				}
				// A const holds in its block; a loop head's, or any other name, in the whole file.
				const headed = isPunct(tokens[openerBefore(tokens, at)], "(");
				const scope = constant === null || headed ? null : ownName(tokens, constant.name)?.scope;
				bind(target.value, module, scope ?? whole);
				return;
			}
			if (isPunct(target, "}")) {
				// An exported pattern hands the module's members on under its own names.
				if (declared?.exported === true) use(module, null, start);
				pattern(module, at);
				return;
			}
		}
		if (dropped(tokens, first, end)) return;
		// The first argument of a keyed call reads its one key: vi.spyOn(childProcess, "spawn").
		const key = keyedCall(tokens, found, start, end);
		use(module, key, start);
	};
	// The string "process" at tokens[at] where it names the global object's process: its key in
	// brackets (globalThis["process"], past casts and non-null assertions on the global object too),
	// read as process; the key of Reflect.get on the global object,
	// whose value is process; and the key of the other keyed calls on it, which set, replace or hand
	// on process, or of Vitest's stubGlobal, which replaces it: each a use of process whole.
	const globalProcess = (at: number): void => {
		const open = at - 1;
		const close = step(tokens, at);
		const bracketed = isPunct(tokens[open], "[") && isPunct(tokens[close], "]");
		if (bracketed && globalOwner(tokens, open - 1)) {
			let start = open - 1;
			while (isPunct(tokens[start], "!")) start--;
			if (isPunct(tokens[start], ")")) start = matchingOpener(tokens, start);
			after("process", start, close);
			return;
		}
		if (!isPunct(tokens[open], ",") && !isPunct(tokens[open], "(")) return;
		const call = openerBefore(tokens, at);
		const [first, second] = isPunct(tokens[call], "(") ? argumentsOf(tokens, call).args : [];
		const callee = `${tokens[call - 3]?.value}.${tokens[call - 1]?.value}`;
		if (tokens[call - 1]?.value === "stubGlobal" && first?.[0] === at && first[1] === close) {
			use("process", null, at);
			return;
		}
		if (!KEYED_CALLS.has(callee) || second?.[0] !== at || second[1] !== close) return;
		const target = first === undefined ? undefined : tokens[first[0]];
		const onGlobal =
			first !== undefined &&
			first[1] === first[0] + 1 &&
			target?.type === "name" &&
			GLOBAL_OBJECTS.has(target.value);
		if (!onGlobal) return;
		if (callee === "Reflect.get") {
			after("process", chainStart(tokens, call - 1), argumentsOf(tokens, call).close);
		} else if (callee !== "Reflect.has") use("process", null, at);
	};
	const pattern = (module: string, close: number): void => {
		const open = matchingOpener(tokens, close);
		for (let at = open + 1; at < close; at++) {
			const lead = isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",");
			if (!lead) continue;
			const name = tokens[at];
			if (isPunct(name, "[")) use(module, "[computed]", at, true);
			else if (isPunct(name, ".")) use(module, null, at);
			else if (name?.type === "name" && !isName(name, "type")) use(module, name.value, at);
			else if (name?.type === "string") use(module, wordAt(tokens, found, at) ?? "[computed]", at);
		}
	};
	for (const [k, token] of tokens.entries()) {
		const entry = token.type === "string" ? found[token.literal] : undefined;
		const module = entry === undefined ? null : moduleOf(entry.value);
		if (module === null || entry === undefined) continue;
		if (isName(tokens[k - 1], FROM)) {
			let start = k - 2;
			while (start > 0 && !isName(tokens[start], IMPORT) && !isName(tokens[start], "export"))
				start--;
			if (isName(tokens[start + 1], "type")) continue;
			if (isName(tokens[start], "export")) {
				if (isPunct(tokens[start + 1], "*")) use(module, null, k);
				else if (isPunct(tokens[k - 2], "}")) pattern(module, k - 2);
				continue;
			}
			for (let at = start + 1; at < k - 1; at++) {
				const name = tokens[at];
				if (isPunct(name, "}")) pattern(module, at);
				else if (
					name?.type === "name" &&
					!isName(name, "as") &&
					(at === start + 1 ||
						isPunct(tokens[at - 1], "*") ||
						(isName(tokens[at - 1], "as") && isPunct(tokens[at - 2], "*")))
				) {
					if (!isPunct(tokens[at + 1], "*")) bind(name.value, module);
				}
			}
			continue;
		}
		if (isName(tokens[k - 1], IMPORT) && !isPunct(tokens[k + 1], ")")) continue;
		const loads = ["static", "bare", "dynamic", "require", "create-require"].includes(
			entry.kind ?? "",
		);
		const actual =
			entry.kind === "mock" &&
			["importActual", "importMock"].includes(tokens[calleeEnd(tokens, k - 1)]?.value ?? "");
		// import() takes import attributes after the specifier, and loads the same module.
		const attributed =
			isPunct(tokens[k + 1], ",") && isName(tokens[k - 2], IMPORT) && !memberDot(tokens, k - 3);
		const sole = soleEnd(tokens, k);
		if (!isPunct(tokens[k - 1], "(") || (sole < 0 && !attributed)) continue;
		if (!loads && !actual && !(withProcess && builtinCall(tokens, k))) continue;
		let start = calleeStart(tokens, k - 1);
		let end = sole >= 0 ? sole : argumentsOf(tokens, k - 1).close;
		if (isName(tokens[start - 1], "await")) start--;
		while (isPunct(tokens[start - 1], "(") && argumentsOf(tokens, start - 1).close === end + 1) {
			start--;
			end++;
		}
		after(module, start, end);
	}
	const read = (k: number, token: Token): void => {
		if (withProcess && token.type === "string" && wordAt(tokens, found, k) === "process") {
			globalProcess(k);
			return;
		}
		if (token.type !== "name" || isPunct(tokens[k - 1], "#")) return;
		const dotted = memberDot(tokens, k - 1);
		// The global object's process is process, past casts and non-null assertions too.
		const owned = dotted && globalOwner(tokens, k - 2);
		if (dotted && !(owned && token.value === "process")) return;
		const named = withProcess && token.value === "process";
		const local = named && !dotted && ownAt(tokens, "process", k);
		const module = named && !local ? "process" : moduleAt(token.value, k);
		if (module === undefined) return;
		const own = !dotted && ownName(tokens, k) !== null;
		// A loading module exported, or stored in an object under its own name, is handed on whole.
		const shorthand =
			(isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",")) &&
			(isPunct(tokens[k + 1], "}") || isPunct(tokens[k + 1], ","));
		const exported =
			exportClause(tokens, k) ||
			(isName(tokens[k - 1], "default") && isName(tokens[k - 2], "export") && endsAfter(tokens, k));
		if (loadingModule(module) && (exported || (shorthand && !own))) {
			use(module, null, k);
			return;
		}
		// A write of the name or of the global object's process (assigned, updated, a loop's or a
		// pattern's target) replaces process: a use of it whole.
		const inert =
			keyed(tokens, k) || memberStart(tokens, k) || typeName(tokens, k) || exportedFrom(tokens, k);
		if (own || (!dotted && inert)) return;
		// A const of the global object's process by its own name is process in its block.
		const start = dotted ? chainStart(tokens, k) : k;
		const constant = dotted ? constAt(tokens, start, k) : null;
		const renamed = !isName(tokens[constant?.name ?? -1], "process");
		after(module, renamed ? k : start, k);
	};
	const loads = uses.length;
	for (let last = -1; last !== bound; ) {
		last = bound;
		uses.length = loads;
		for (const [k, token] of tokens.entries()) read(k, token);
	}
	if (withProcess) BUILTIN_USES.set(tokens, uses);
	return uses;
}

// Whether the value tokens[start, end] is dropped: it is the whole operand of a void, or a whole
// expression statement, or an await's that is one.
function dropped(tokens: readonly Token[], start: number, end: number): boolean {
	let first = start;
	while (isName(tokens[first - 1], "await") && !memberDot(tokens, first - 2)) first--;
	const next = tokens[end + 1];
	const goesOn = [".", "[", "(", "!", "?"].some((mark) => isPunct(next, mark));
	if (operandOf(tokens, first, ["void"]) && !goesOn && next?.type !== "string") return true;
	const operator = ["in", "instanceof"].some((word) => isName(next, word));
	const ends =
		next === undefined ||
		isPunct(next, ";") ||
		isPunct(next, "}") ||
		(next.line && next.type === "name" && !operator);
	const lead = tokens[first - 1];
	const headed = isPunct(lead, ")") && lead?.head === true;
	// In a block, a colon that is no conditional's is a case's, a default's or a label's.
	const labelled = isPunct(lead, ":") && !branched(tokens, first - 1);
	const starts =
		headed ||
		labelled ||
		isName(lead, "else") ||
		isName(lead, "do") ||
		startsStatement(tokens, first) ||
		(tokens[first]?.line === true &&
			(endsValue(tokens, first - 1) || annotation(tokens, first - 1)));
	const open = openerBefore(tokens, first);
	// Only a block's { } holds a ;, a body's after a return type that is a function's among them.
	const closed = isPunct(next, ";") && isPunct(tokens[open], "{");
	return ends && starts && (open < 0 || closed || blockAt(tokens, open));
}

// The one plain string key of the keyed call (KEYED_CALLS) whose first argument is tokens[start,
// end]; null where the value is no such argument.
function keyedCall(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
): string | null {
	const open = start - 1;
	if (!isPunct(tokens[open], "(") || !KEYED_CALLS.has(helperCall(tokens, open))) return null;
	const [first, second] = argumentsOf(tokens, open).args;
	if (first?.[1] !== end + 1 || second === undefined) return null;
	const plain = second[1] === step(tokens, second[0]) && tokens[second[0]]?.type === "string";
	return plain ? wordAt(tokens, found, second[0]) : null;
}

// The members of a mock's state that hold the objects its calls were made on, and the mock's call
// that makes it return its own.
const THIS_RECORDS = /^(?:contexts|instances)$/;
const RETURNS_THIS = /^mockReturnThis$/;
// The mock's calls that give it what it does or what it returns.
const MOCK_GIVES =
	/^(?:mock(?:Implementation|ReturnValue|ResolvedValue|RejectedValue)(?:Once)?|withImplementation)$/;

// Each this, and each mock's record of one, that may be process or the global object: a this that a
// function, method or accessor of the file reads which is given to either, by an assignment, a call
// of a member or a keyed call, or to stubGlobal, or by MOCK_GIVES to anything but a mock function or a
// spy of another object; mockReturnThis and THIS_RECORDS of anything but such a spy; and, in a CommonJS
// module that isn't strict, a this in brackets outside a class and an object literal's methods, as a
// plain function's is the global object there. Outside every bracket it is the module's exports.
function thisUses(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	commonjs: boolean,
): Unplaced[] {
	const items: Unplaced[] = [];
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	const directive = /^(["'])use strict\1$/.test(text.slice(tokens[0]?.start, tokens[0]?.end));
	const sloppy = commonjs && !(directive && isPunct(tokens[1], ";"));
	for (let k = 0; sloppy && k < tokens.length; k++) {
		if (isPunct(tokens[k], "{") && classBody(tokens, k)) k = argumentsOf(tokens, k).close;
		else if (thisAt(tokens, k) && openerBefore(tokens, k) >= 0) {
			const owner = thisOwner(tokens, k);
			const method = !functionLed(tokens, owner) && objectAt(tokens, openerBefore(tokens, owner));
			if (!method) report("this", k);
		}
	}
	// The keyed calls on a member of either, vi.spyOn's among them, each by its (.
	const spies = new Set<number>();
	// Whether a function that reads its own this is given to the member of either that starts at
	// tokens[start] and whose name or key's [ is tokens[at], or to a keyed call on it.
	const given = (start: number, at: number): boolean => {
		const last = isPunct(tokens[at], "[") ? argumentsOf(tokens, at).close : at;
		const { start: s, end: e } = unwrapped(tokens, start, last, names);
		const keyed = KEYED_CALLS.has(helperCall(tokens, s - 1));
		const open = keyed ? s - 1 : callAfter(tokens, e);
		const { close } = open < 0 ? { close: e } : argumentsOf(tokens, open);
		const values = [...givenAfter(tokens, close)];
		if (open >= 0) values.push([open + 1, close]);
		if (keyed) spies.add(open);
		return values.some(([from, to]) => holdsThis(tokens, from, to));
	};
	for (const { module, start, at } of builtinUses(tokens, found)) {
		if (module === "process" && given(start, at)) report("this", at);
	}
	for (const k of globalPlaces(tokens)) {
		const { at } = readAt(tokens, found, names, k, k, false);
		if (given(k, at)) report("this", k);
	}
	for (const k of placesOf(tokens, "stubGlobal")) {
		const [from, to] = argumentsOf(tokens, callAfter(tokens, k)).args[1] ?? [0, 0];
		if (holdsThis(tokens, from, to)) report("this", k);
	}
	const recorded = tokens.some((_, k) => THIS_RECORDS.test(wordAt(tokens, found, k) ?? ""));
	// Whether the mock's state read at tokens[k] is read for one of THIS_RECORDS: by its name, by a key
	// the reader can't read, or, in a file that names one, by any form but a member's name.
	const records = (k: number): boolean => {
		let end = k;
		while (isPunct(tokens[end + 1], "]") || isPunct(tokens[end + 1], "!")) end++;
		if (callAfter(tokens, end) >= 0) return false;
		if (!isPunct(tokens[end + 1], ".") && !isPunct(tokens[end + 1], "[")) return recorded;
		const member = memberName(tokens, found, end + 2);
		return member === null || THIS_RECORDS.test(member);
	};
	for (const [k, token] of tokens.entries()) {
		const word = wordAt(tokens, found, k) ?? "";
		const state = isName(token, "mock") || memberName(tokens, found, k) === "mock";
		const returns = RETURNS_THIS.test(word);
		if ((returns || (state && records(k))) && !otherSpy(tokens, k - 2, spies)) {
			report(state ? "mock" : "return", k);
		}
		if (!MOCK_GIVES.test(word)) continue;
		const member = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "[");
		const last = isPunct(tokens[k - 1], "[") ? k + 1 : k;
		const open = callAfter(tokens, unwrapped(tokens, chainStart(tokens, k), last, names).end);
		const own = open >= 0 && holdsThis(tokens, open + 1, argumentsOf(tokens, open).close);
		if (own && !(member && otherSpy(tokens, k - 2, spies, true))) report("this", k);
	}
	return items;
}

// Whether tokens[at] is a this read for its value: no member's or key's name, and no parameter.
function thisAt(tokens: readonly Token[], at: number): boolean {
	if (!isName(tokens[at], "this") || memberDot(tokens, at - 1)) return false;
	return !isPunct(tokens[at + 1], ":") || branched(tokens, at);
}

// The functions, methods and accessors of a file, each by the ( of its parameters and the { of its
// body, as that (; an arrow has no this of its own. Read once for each token list.
const OWN_THIS = new WeakMap<readonly Token[], ReadonlyMap<number, number>>();
function ownThis(tokens: readonly Token[]): ReadonlyMap<number, number> {
	const known = OWN_THIS.get(tokens);
	if (known !== undefined) return known;
	const bodies = new Map<number, number>();
	for (const [open, token] of tokens.entries()) {
		if (!isPunct(token, "(")) continue;
		const { close } = argumentsOf(tokens, open);
		const typed = bodyAfter(tokens, close);
		const body = typed >= 0 ? typed : close + 1;
		if (functionBody(tokens, body)) bodies.set(open, open).set(body, open);
	}
	OWN_THIS.set(tokens, bodies);
	return bodies;
}

// The function whose this tokens[at] reads, past the arrows and blocks it stands in, by the ( of its
// parameters; -1 for none.
function thisOwner(tokens: readonly Token[], at: number): number {
	const bodies = ownThis(tokens);
	let open = openerBefore(tokens, at);
	while (open >= 0 && !bodies.has(open)) open = openerBefore(tokens, open);
	return bodies.get(open) ?? -1;
}

// What the name, member or call that ends at tokens[at] is given where it stands, each tokens[start,
// end): what an assignment, a declarator or a for-of head gives it or a pattern around it; or, where
// its chain goes on, what MOCK_GIVES in it take.
function givenAfter(tokens: readonly Token[], at: number): (readonly [number, number])[] {
	const given: (readonly [number, number])[] = [];
	let end = writeOf(tokens, at)?.end ?? at;
	if (goesOn(tokens[end + 1])) {
		const last = valueEnd(tokens, end + 1);
		for (let k = end + 1; k < last; k = step(tokens, k)) {
			const mocks = MOCK_GIVES.test(tokens[calleeEnd(tokens, k)]?.value ?? "");
			if (isPunct(tokens[k], "(") && mocks) given.push([k + 1, argumentsOf(tokens, k).close]);
		}
		return given;
	}
	for (;;) {
		if (writeAfter(tokens, end) !== null) given.push([end + 1, valueEnd(tokens, end + 1)]);
		const open = openerBefore(tokens, end + 1);
		if (open < 0 || memberBracket(tokens, open)) return given;
		end = argumentsOf(tokens, open).close;
	}
}

// Whether tokens[start, end) hold a function of the file that reads its own this, but in a class
// written there, where it is the class's: one written there, one the file gives a name that is read
// there, by an element or a key too, or one that a function called there by such a name returns.
function holdsThis(
	tokens: readonly Token[],
	start: number,
	end: number,
	seen: Set<number> = new Set(),
): boolean {
	if (seen.has(start)) return false;
	seen.add(start);
	for (let k = start; k < end; k++) {
		if (isPunct(tokens[k], "{") && classBody(tokens, k)) k = argumentsOf(tokens, k).close;
		else if (thisAt(tokens, k) && thisOwner(tokens, k) >= start) return true;
	}
	for (let k = start; k < end; k = step(tokens, k)) {
		const token = tokens[k];
		if (functionBody(tokens, k) || (isPunct(token, "(") && parameterList(tokens, k))) {
			k = argumentsOf(tokens, k).close;
			continue;
		}
		const member = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#");
		const key = isPunct(tokens[k + 1], ":") && !branched(tokens, k);
		if (token?.type !== "name" || key || (!member && RESERVED.has(token.value))) continue;
		const called = callAfter(tokens, k) >= 0;
		if (!called && !isPunct(tokens[k + 1], "[") && goesOn(tokens[k + 1])) continue;
		const named = valuesNamed(tokens, token.value, member);
		const values = called ? named.flatMap(([from, to]) => firstReturned(tokens, from, to)) : named;
		if (values.some(([from, to]) => holdsThis(tokens, from, to, seen))) return true;
	}
	return false;
}

// The values the first function written in tokens[start, end) returns, each tokens[start, end).
function firstReturned(
	tokens: readonly Token[],
	start: number,
	end: number,
): (readonly [number, number])[] {
	for (let k = start; k < end; k++) {
		if (isPunct(tokens[k], "(") && parameterList(tokens, k)) return returned(tokens, k) ?? [];
	}
	return [];
}

// The values a file gives a name, or a member's name, each tokens[start, end): a function declared
// so, or a method or an accessor so named, from its parameters on, a property's value, or a
// declarator's after its type, and what else each of the name's places is given (givenAfter).
function valuesNamed(
	tokens: readonly Token[],
	name: string,
	member: boolean,
): (readonly [number, number])[] {
	return placesOf(tokens, name).flatMap((k) => {
		if (!member && memberDot(tokens, k - 1)) return [];
		const open = callAfter(tokens, k);
		if (isPunct(tokens[k + 1], ":")) return [[k + 2, valueEnd(tokens, k + 2)]];
		if (ownThis(tokens).get(open) !== open) return givenAfter(tokens, k);
		if (!member && !functionLed(tokens, open)) return [];
		return [[open, argumentsOf(tokens, bodyOf(tokens, argumentsOf(tokens, open).close)).close]];
	});
}

// Whether the value that ends at tokens[end] is a spy of something other than process and the global
// object: a vi.spyOn call that is none of `spies`, or a vi.fn one with `fns`, what a mock's own calls
// on one give, or a name that only consts bind, each to one.
function otherSpy(
	tokens: readonly Token[],
	end: number,
	spies: ReadonlySet<number>,
	fns = false,
): boolean {
	const open = isPunct(tokens[end], ")") ? matchingOpener(tokens, end) : -1;
	const callee = calleeEnd(tokens, open);
	// A call with type arguments looks like a value in parentheses.
	const inner = callee < open - 1 ? -1 : ownerEnd(tokens, end);
	if (inner >= 0 && inner !== end) return otherSpy(tokens, inner, spies, fns);
	if (inner < 0) {
		if (fns && helperCall(tokens, callee + 1) === "vi.fn") return true;
		if (helperCall(tokens, open) === "vi.spyOn") return !spies.has(open);
		const mocks = memberDot(tokens, callee - 1) && /^mock/.test(tokens[callee]?.value ?? "");
		return mocks && otherSpy(tokens, callee - 2, spies, fns);
	}
	const name = tokens[end];
	if (name?.type !== "name" || memberDot(tokens, end - 1)) return false;
	const sites = bindingSites(tokens, name.value);
	return (
		sites.length > 0 &&
		sites.every((site) => {
			const equals = typed(tokens, site + 1);
			const last = valueEnd(tokens, equals + 1) - 1;
			const held = isName(tokens[site - 1], "const") && last < end;
			return held && otherSpy(tokens, valueWithin(tokens, equals + 1, last)[1], spies, fns);
		})
	);
}

// node:child_process's calls that start a process, and the programs a child may be: node by its
// file's last segment, node or node.exe in any case and through any folder, and Node's own path by
// any member of process that gives it; and the shells, by their file's last segment too.
const CHILD_MODULES = new Set(["child_process", "node:child_process"]);
const CHILD_CALLS = new Set([
	...["execFile", "execFileSync", "spawn", "spawnSync", "fork", "exec", "execSync"],
]);
const NODE_NAME = /^node(?:\.exe)?$/i;
// process's members that give Node's own path: execPath, argv0 and argv's first element, and the
// variables npm and pnpm set to it.
const NODE_MEMBERS = new Set(["execPath", "argv0", "argv 0"]);
const NODE_VARIABLES = /^env (?:npm_node_execpath|node)$/i;
// The shells, each of which runs code its arguments or its input give it, by family and with a
// version (ksh93, bash5, pwsh-preview), and of them the POSIX ones, which run a script file a word
// names when no flag gives them code.
const SHELL_NAME =
	/^(?:[\w.-]*sh(?:-?[\d.]+)?|rbash|busybox|fish|cmd|pwsh(?:-preview)?|powershell|nu|nushell)(?:\.exe)?$/i;
// The programs that run a program their words name, or any program by their own rules: env, the
// package managers and their runners (npx, pnpm, npm, yarn and corepack), and the system's wrappers
// that run a command (nice, timeout, xargs, busybox, nohup, setsid, stdbuf, sudo, doas, time, ionice,
// taskset, chrt, flock, script, strace, ltrace, wsl, chroot, unshare, nsenter, runuser, su, watch,
// firejail, prlimit, numactl, xvfb-run, dbus-run-session, systemd-run and caffeinate). A child
// whose program is one is refused unless the reviewed table names it: the reader doesn't read
// through one to the program behind it.
const WRAPPERS = new Set([
	...["env", "npx", "pnpm", "npm", "yarn", "corepack", "nice", "timeout", "xargs", "busybox"],
	...["nohup", "setsid", "stdbuf", "sudo", "doas", "time", "ionice", "taskset", "chrt", "flock"],
	...["script", "strace", "ltrace", "wsl", "chroot", "unshare", "nsenter", "runuser", "su"],
	...["watch", "firejail", "prlimit", "numactl", "xvfb-run", "dbus-run-session", "systemd-run"],
	"caffeinate",
]);
// Whether a program's file is one of WRAPPERS, in any case and past .exe, or one git starts for a
// word of its own by a dashed name (git-upload-pack, git-shell, git-lfs), whose words gitCode
// doesn't read.
const wrapperName = (name: string): boolean =>
	WRAPPERS.has(name.toLowerCase().replace(/\.exe$/, "")) || /^git-/i.test(name);
// The shells by their own names, with a version, for a word that names a program by no path or
// extension, where the family's names would take an ordinary word that ends in sh (push).
const SHELL_WORDS =
	/^(?:(?:ba|da|z|k|mk|a|c|tc|y|o)?sh(?:-?[\d.]+)?|rbash|fish|busybox|cmd|pwsh(?:-preview)?|powershell|nu|nushell)(?:\.exe)?$/i;
// The interpreters, by their file's last segment in any case, with a version and past .exe: Python
// and its Windows launchers, IPython, Jython and GraalPy, Perl, Ruby, PHP, Deno and Bun, Node by
// its other name and its TypeScript runners (nodejs, tsx and ts-node), and Windows Script Host and
// HTML Applications (cscript, wscript and mshta). Each runs code its words give it (-c, -e, -E,
// -r, --eval, eval and the rest), its input, or a script file no reader reads, so a child whose
// program is one is refused as a shell's is, whatever it runs.
const INTERPRETER_NAME =
	/^(?:python[\d.]*t?w?|pyw?|pypy[\d.]*|perl[\d.]*|ruby[\d.]*w?|deno|bunx?|(?:ipython|jython|graalpy|php)[\d.]*|nodejs|tsx|ts-node|cscript|wscript|mshta)(?:\.exe)?$/i;
// git, by its file's last segment in any case and past .exe.
const GIT_NAME = /^git(?:\.exe)?$/i;
// The other programs a child may be, in any case and past .exe, each of which runs no program and
// loads no file its words name, by its own manual: tasklist and ps list processes, lsof the files
// they hold open, icacls shows, saves and sets a path's access lists, echo writes its words out,
// and mountvol lists, makes and removes a volume's mount points.
const PROGRAMS = /^(?:tasklist|ps|lsof|icacls|echo|mountvol)(?:\.exe)?$/i;
// git's own options before its command word that take the next word as their value.
const GIT_VALUED = new Set([
	...["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"],
	"--shallow-file",
]);
// The config keys whose values git runs as a command, or which make it read config, hooks or
// templates from elsewhere, in any case: an alias, the core commands, a credential helper, diff,
// merge and filter drivers and tools, a signing program, an editor or a pager, an include, a
// template folder, a remote's programs, a browser, a viewer, a hook and a submodule's update.
const GIT_COMMAND_KEYS = new RegExp(
	[
		"^alias\\.",
		"^core\\.(?:sshcommand|editor|pager|fsmonitor|hookspath|askpass|gitproxy)$",
		"^core\\.alternaterefscommand$",
		"^(?:credential|diff|difftool|merge|mergetool|filter|gpg|pager|browser|man|tar|help|hook)\\.",
		"^(?:gui|guitool|imap|instaweb|lfs|sendemail|protocol|web|submodule|include|includeif)\\.",
		"^(?:sequence\\.editor|interactive\\.difffilter|init\\.templatedir)$",
		"^uploadpack\\.packobjectshook$",
		"^remote\\..*\\.(?:uploadpack|receivepack|proxy|vcs)$",
	].join("|"),
	"i",
);
// The options and words by which a git command runs a command, or takes a template folder or config
// of its own, by the command: its long options, which git takes by any prefix too, its short ones,
// which it takes in a cluster too, and its words.
const GIT_COMMAND_OPTIONS = new Map<
	string,
	{ readonly long: readonly string[]; readonly short?: RegExp; readonly words?: readonly string[] }
>([
	["clone", { long: ["upload-pack", "template", "config"], short: /^-[^-]*[uc]/ }],
	["fetch", { long: ["upload-pack"] }],
	["pull", { long: ["upload-pack"] }],
	["ls-remote", { long: ["upload-pack", "exec"] }],
	["fetch-pack", { long: ["upload-pack", "exec"] }],
	["push", { long: ["receive-pack", "exec"] }],
	["send-pack", { long: ["receive-pack", "exec"] }],
	["archive", { long: ["exec"] }],
	["rebase", { long: ["exec"], short: /^-[^-]*x/ }],
	["difftool", { long: ["extcmd"], short: /^-[^-]*x/ }],
	["init", { long: ["template"] }],
	["grep", { long: ["open-files-in-pager"], short: /^-[^-]*O/ }],
	["daemon", { long: ["access-hook"] }],
	["submodule", { long: [], words: ["foreach"] }],
	["bisect", { long: [], words: ["run"] }],
]);
// The git commands that run a command, a shell or a browser whatever their words.
const GIT_RUNS = new Set([
	...["filter-branch", "instaweb", "web--browse", "send-email", "remote-ext", "shell"],
	"submodule--helper",
]);
// A remote by a transport's helper, transport::address, which runs the helper's program, and ext's
// a command.
const GIT_TRANSPORT = /^[\w+.-]+::/;
// git's own commands: git 2.53.0's builtins, but for pack-redundant and whatchanged, whose names it
// lets an alias take, and survey, which only Git for Windows adds. Any other word is an alias from
// git's config, or a program it finds as git-<word> (git-lfs, git-submodule).
const GIT_BUILTINS = new Set([
	...["add", "am", "annotate", "apply", "archive", "backfill", "bisect", "blame", "branch"],
	...["bugreport", "bundle", "cat-file", "check-attr", "check-ignore", "check-mailmap"],
	...["check-ref-format", "checkout", "checkout--worker", "checkout-index", "cherry"],
	...["cherry-pick", "clean", "clone", "column", "commit", "commit-graph", "commit-tree", "config"],
	...["count-objects", "credential", "credential-cache", "credential-cache--daemon"],
	...["credential-store", "describe", "diagnose", "diff", "diff-files", "diff-index", "diff-pairs"],
	...["diff-tree", "difftool", "fast-export", "fast-import", "fetch", "fetch-pack"],
	...["fmt-merge-msg", "for-each-ref", "for-each-repo", "format-patch", "fsck", "fsck-objects"],
	...["fsmonitor--daemon", "gc", "get-tar-commit-id", "grep", "hash-object", "help", "hook"],
	...["index-pack", "init", "init-db", "interpret-trailers", "last-modified", "log", "ls-files"],
	...["ls-remote", "ls-tree", "mailinfo", "mailsplit", "maintenance", "merge", "merge-base"],
	...["merge-file", "merge-index", "merge-ours", "merge-recursive", "merge-recursive-ours"],
	...["merge-recursive-theirs", "merge-subtree", "merge-tree", "mktag", "mktree"],
	...["multi-pack-index", "mv", "name-rev", "notes", "pack-objects", "pack-refs", "patch-id"],
	...["pickaxe", "prune", "prune-packed", "pull", "push", "range-diff", "read-tree", "rebase"],
	...["receive-pack", "reflog", "refs", "remote", "remote-ext", "remote-fd", "repack", "replace"],
	...["replay", "repo", "rerere", "reset", "restore", "rev-list", "rev-parse", "revert", "rm"],
	...["send-pack", "shortlog", "show", "show-branch", "show-index", "show-ref", "sparse-checkout"],
	...["stage", "stash", "status", "stripspace", "submodule--helper", "switch", "symbolic-ref"],
	...["tag", "unpack-file", "unpack-objects", "update-index", "update-ref", "update-server-info"],
	...["upload-archive", "upload-archive--writer", "upload-pack", "var", "verify-commit"],
	...["verify-pack", "verify-tag", "version", "worktree", "write-tree"],
]);
// git's other names for a command the readers here read, as git 2.53.0 takes them: init-db for
// init.
const GIT_SYNONYMS: ReadonlyMap<string, string> = new Map([["init-db", "init"]]);

// The command git may run for a command word: the word in lower case, past one .exe, which Git for
// Windows drops, and by the command it is another name for.
function gitCommand(word: string | undefined): string | undefined {
	const name = word?.toLowerCase().replace(/\.exe$/, "");
	return name === undefined ? undefined : (GIT_SYNONYMS.get(name) ?? name);
}

// Whether git's words, read in full or null where the reader can't read them, may give it config or
// a command to run: -c, --config-env or --exec-path= before its command word; a command word that
// isn't one of GIT_BUILTINS as written (Status or status.exe may be an alias), or is one of
// GIT_RUNS; a remote by a transport's helper; config given a key of GIT_COMMAND_KEYS; a command's
// option or word of GIT_COMMAND_OPTIONS; and a word the reader can't read after config or a command
// of those, each command by the one git may run for its word (gitCommand).
function gitCode(words: readonly string[] | null): boolean {
	if (words === null) return true;
	let k = 0;
	for (; k < words.length; k++) {
		const word = words[k] ?? "";
		if (word === "-c") return true;
		if (word.startsWith("--config-env") || word.startsWith("--exec-path=")) return true;
		if (GIT_VALUED.has(word)) k++;
		else if (!word.startsWith("-")) break;
	}
	const command = gitCommand(words[k]);
	if (command === undefined) return false;
	if (!GIT_BUILTINS.has(words[k] ?? "")) return true;
	if (command === UNPLACED_PROGRAM || GIT_RUNS.has(command)) return true;
	const rest = words.slice(k + 1);
	if (rest.some((word) => GIT_TRANSPORT.test(word))) return true;
	const options = GIT_COMMAND_OPTIONS.get(command);
	if (command !== "config" && options === undefined) return false;
	if (rest.includes(UNPLACED_PROGRAM)) return true;
	if (options === undefined) return rest.some((word) => GIT_COMMAND_KEYS.test(word));
	return rest.some((word) => {
		if (options.words?.includes(word)) return true;
		if (options.short?.test(word)) return true;
		const name = word.startsWith("--") ? (word.slice(2).split("=")[0] ?? "") : "";
		return name !== "" && options.long.some((option) => option.startsWith(name));
	});
}

// The flags that give node code in place of a script: eval, print, and stdin as an ES module.
const NODE_CODE = /^(?:-e|-p|-pe|-ep|--eval(?:=.*)?|--print(?:=.*)?|--input-type(?:=.*)?|-)$/s;
// Whether a program's words hold one of those flags where node would read its own options, as the
// program may be node by another name: from the first word through each that starts with a dash
// and the one after an option without an =, which may be its value. A word the reader can't read
// may be an option, so it keeps them open. A list it can't read at all (null) holds none.
function codeFlag(words: readonly string[] | null): boolean {
	let value = false;
	for (const word of words ?? []) {
		if (NODE_CODE.test(word)) return true;
		const option = word.startsWith("-") || word === UNPLACED_PROGRAM;
		if (!option && !value) return false;
		value = option && !word.includes("=");
	}
	return false;
}
// The options by which Node loads an env file or a module before its program, by their names with
// dashes: an env file's, which Node reads wherever it stands, after the script too, and a preload's
// or a loader's.
const NODE_LOADS = /^--(?:env-file(?:-if-exists)?|import|require|loader|experimental-loader)$/;

// Whether a node child's argument array literal, tokens[range], past its first `skip` elements, may
// make Node load what no reader reads: a value that goes on past the literal, an element that isn't
// one plain string, which may hold any option, or an option of NODE_LOADS, alone or with its =value
// and by either separator, or -r.
function nodeArgsLoad(
	tokens: readonly Token[],
	found: readonly Scanned[],
	range: readonly [number, number],
	skip: number,
): boolean {
	const { args, close } = argumentsOf(tokens, range[0]);
	if (close !== range[1] - 1) return true;
	return args.slice(skip).some(([from, to]) => {
		const plain = tokens[from]?.type === "string" && to === step(tokens, from);
		const word = plain ? wordAt(tokens, found, from) : null;
		if (word === null) return true;
		const name = word.split("=", 1)[0]?.replaceAll("_", "-") ?? "";
		return word === "-r" || NODE_LOADS.test(name);
	});
}

// A shell command that names node as a word once its quotes, escapes and carets are taken out: node
// or node.exe past trailing dots and blanks, with no character after it that a file's name goes on
// with (a comma, an equals sign or a brace ends it for cmd or a shell).
const NODE_WORD = /(?:^|[^\w.-])node(?:\.exe)?[. ]*(?![\w.-])/i;
// The expansions that may build a command's word where no reader sees it (a variable, a command's
// output, a cmd variable), and, outside quotes, a glob or a brace, which the shell expands to the
// names it finds or builds.
const SHELL_EXPANSION = /\$|`|%[^%\s]*%/;
const SHELL_GLOB = /[*?[{]/;
const SHELL_QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
const SHELL_QUOTES = /["'\\^`]/g;
// A command line's tokens: its control marks, which start a command, its redirections, and its
// words.
const COMMAND_TOKENS = /[;&|(){}!\n\r]|[<>]+&?|[^\s;&|(){}!<>]+/g;
const COMMAND_START = /^[;&|(){}!\n\r]$/;
// A command line as written, and with the two blanks cmd.exe ends a name at that \s doesn't know.
const cmdReadings = (line: string): string[] => [line, line.replace(/[\u0085\u180e]/g, " ")];
const COMMAND_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until"]);
// The words a shell runs a command's words after as a program: the wrappers, the builtins exec,
// command and builtin, time, and cmd's start and call.
const RUNS_WORDS = new Set([...WRAPPERS, "exec", "command", "builtin", "time", "start", "call"]);
// A batch file, which cmd runs as its own code at a program word.
const BATCH = /\.(?:bat|cmd)$/i;
// A file's last segment, past the trailing dots and blanks Windows drops from a name. A colon ends a
// segment too: Windows reads C:x as x in that drive's working folder.
const segmentOf = (value: string): string =>
	(value.split(/[\\/:]/).at(-1) ?? "").replace(/[. ]+$/, "");
// Whether a value names a file by a path: a folder, a drive's root or a drive's working folder.
const PATH_PROGRAM = /[\\/:]/;

// The words of one reading of a command line that stand where a shell runs a program: each command's
// first word, past its assignments, redirections and keywords, and every word but a flag after one
// of RUNS_WORDS.
function programWords(reading: string): string[] {
	const words: string[] = [];
	let program = true;
	let runs = false;
	let target = false;
	for (const token of reading.match(COMMAND_TOKENS) ?? []) {
		if (COMMAND_START.test(token)) {
			program = true;
			runs = false;
			target = false;
		} else if (/^[<>]/.test(token)) target = true;
		else if (target) target = false;
		else if (program && (/^[A-Za-z_]\w*=/.test(token) || COMMAND_KEYWORDS.has(token))) continue;
		else {
			if (program || (runs && !token.startsWith("-"))) words.push(token);
			if (program) runs = RUNS_WORDS.has(segmentOf(token).toLowerCase());
			program = false;
		}
	}
	return words;
}

// Whether a child's word that holds a command line, which a program's option may hand a shell, may
// run code no reader reads: an expansion, or a glob or a brace outside quotes; or, read both ways,
// with each backslash a folder separator as cmd reads it and as an escape of the character after it
// as a POSIX shell reads it, and with quotes and carets taken out, a word that names node, or a
// shell, a batch file or a sourced file at a program word.
function shellCode(line: string): boolean {
	if (SHELL_EXPANSION.test(line) || SHELL_GLOB.test(line.replace(SHELL_QUOTED, ""))) return true;
	const readings = [line.replaceAll("\\", "/"), line.replaceAll("\\", "")].map((reading) =>
		reading.replace(SHELL_QUOTES, ""),
	);
	const runsCode = (word: string): boolean =>
		SHELL_NAME.test(segmentOf(word)) ||
		BATCH.test(segmentOf(word)) ||
		word === "." ||
		word === "source";
	const named = (reading: string): boolean =>
		NODE_WORD.test(reading) || programWords(reading).some(runsCode);
	return readings.flatMap(cmdReadings).some(named);
}

// The marks that refuse an exec or execSync command line outside its quotes: a glob or a brace,
// which the shell expands to the names it finds or builds, and a quote it can't pair; and the
// quoted parts of a command line, as a POSIX shell reads them and as cmd does, which takes only
// double quotes.
const COMMAND_MARKS = /[*?[{}'"]/;
const SHELL_PAIRED = /'[^']*'|"[^"]*"/g;
const CMD_QUOTED = /"[^"]*"/g;

// The words of each command of one reading of a command line, past its assignments, redirections
// and keywords.
function commandWords(reading: string): string[][] {
	const commands: string[][] = [];
	let words: string[] | null = null;
	let target = false;
	for (const token of reading.match(COMMAND_TOKENS) ?? []) {
		if (COMMAND_START.test(token)) {
			words = null;
			target = false;
		} else if (/^[<>]/.test(token)) target = true;
		else if (target) target = false;
		else if (words !== null) words.push(token);
		else if (!/^[A-Za-z_]\w*=/.test(token) && !COMMAND_KEYWORDS.has(token)) {
			words = [token];
			commands.push(words);
		}
	}
	return commands;
}

// A command line's parts as a POSIX shell reads them: its control marks, its redirections with the
// number before them, and its words with their quoted parts.
const SHELL_PARTS = /[;&|()\n]|\d*[<>]+[&|]?|(?:'[^']*'|"[^"]*"|[^ \t\n;&|()<>'"])+/g;
// The NAME=value words commandWords reads as one word, with their names.
const PLAIN_ASSIGNMENT = /^([A-Za-z_]\w*)=[^\s;&|(){}!<>]*$/;

// Whether one of the NAME=value words that lead a command of a line, or stand alone as one, sets a
// variable a child's env object may not (envUnread), or is one commandWords can't read, which takes
// another word for the program after it: NAME+=value, or a value that holds a blank or a mark.
function commandVariables(line: string): boolean {
	let leads = true;
	let target = false;
	for (const [part] of line.matchAll(SHELL_PARTS)) {
		if (/^[;&|()\n]$/.test(part)) {
			leads = true;
			target = false;
		} else if (/^\d*[<>]/.test(part)) target = true;
		else if (target) target = false;
		else if (leads && part !== "!" && !COMMAND_KEYWORDS.has(part)) {
			leads = /^[A-Za-z_]\w*\+?=/.test(part);
			const name = PLAIN_ASSIGNMENT.exec(part)?.[1];
			if (leads && (name === undefined || LOADING_VARIABLES.test(name))) return true;
		}
	}
	return false;
}

// Whether an exec or execSync command line may run code no reader reads, read only far enough to
// find its words: an expansion or a backslash anywhere; a glob, a brace or a quote it can't pair
// outside its quotes; a redirection from a file outside cmd's quotes; or, with quotes and carets
// taken out, a word that names node, a program word the reader doesn't place (placedProgram) or that
// is a shell, an interpreter, a batch file, a sourced file, one of WRAPPERS or of the builtins that
// run the words after them (RUNS_WORDS), which the reader doesn't read through, a program given an
// eval, print or stdin flag among its options (codeFlag), a later word that names a shell or an
// interpreter, which a program's option may run, and git given config or a command by its words
// (gitCode).
function commandCode(line: string): boolean {
	if (SHELL_EXPANSION.test(line) || line.includes("\\")) return true;
	if (COMMAND_MARKS.test(line.replace(SHELL_PAIRED, ""))) return true;
	if (line.replace(CMD_QUOTED, "").includes("<")) return true;
	if (commandVariables(line)) return true;
	const reading = line.replace(SHELL_QUOTES, "");
	const runs = (program: string): boolean => {
		const file = segmentOf(program);
		return (
			SHELL_NAME.test(file) ||
			INTERPRETER_NAME.test(file) ||
			BATCH.test(file) ||
			wrapperName(file) ||
			RUNS_WORDS.has(file.toLowerCase()) ||
			program === "." ||
			program === "source"
		);
	};
	const git = ([program = "", ...rest]: readonly string[]): boolean =>
		GIT_NAME.test(segmentOf(program)) && gitCode(rest);
	const named = ([, ...rest]: readonly string[]): boolean =>
		rest.some((word) => !word.startsWith("-") && namesNodeOrShell(word));
	const commands = cmdReadings(reading).flatMap(commandWords);
	return (
		commands.some(([program = ""]) => !placedProgram(program)) ||
		NODE_WORD.test(reading) ||
		commands.some(([program = "", ...rest]) => runs(program) || codeFlag(rest)) ||
		commands.some(named) ||
		commands.some(git)
	);
}

// A program the reader takes for Node's own path, whatever its file's name, and one it can't place.
const NODE_PATH = "\u0000node";
const UNPLACED_PROGRAM = "\u0000unplaced";
// biome-ignore lint/suspicious/noTemplateCurlyInString: the text the scanner writes for a substitution.
const SUBSTITUTION = "${}";

// Whether a program is one the reader places by its name: node, whose script it reads, git, whose
// words gitCode reads, or one of PROGRAMS. Any other, one it can't place and one given by a path,
// where the module may have put a file of its own, pass only by the reviewed table.
const placedProgram = (name: string): boolean =>
	name === NODE_PATH || NODE_NAME.test(name) || GIT_NAME.test(name) || PROGRAMS.test(name);

// The names a module binds to node:child_process's members, and to the module as a whole: an
// import clause's, and a declaration's or pattern's of a call that loads it (require, import(), an
// import() with attributes, a made require, process.getBuiltinModule, vi.importActual), past a type
// annotation, a pattern of a name bound to the whole, and the name of each const declaration where
// the reader reads a reference of any of these, or of a member of the whole by name, as an alias
// (readAt): past its wrappers, through promisify(f), whose calls take f's arguments, and through
// vi.mocked(f), whose value is f itself. Each binding of a name is kept with its block, so that a
// name bound in several is read in each as what that one binds.
function childBindings(
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	runners: ReadonlyMap<string, string> = new Map(),
): ReadonlyMap<string, readonly ChildBinding[]> {
	const file: Block = { start: 0, end: tokens.length };
	const bindings = new Map<string, readonly ChildBinding[]>(
		[...runners].map(([name, call]) => [name, [{ call, block: file, wide: true, mocked: false }]]),
	);
	let size = 0;
	const bind = (name: string, call: string | null, block: Block, wide = true, mocked = false) => {
		const known = bindings.get(name) ?? [];
		const same = (old: ChildBinding): boolean =>
			old.call === call && old.block.start === block.start && old.mocked === mocked;
		if (known.some(same)) return;
		bindings.set(name, [...known, { call, block, wide, mocked }]);
		size++;
	};
	// Where a declarator's names hold: a const's or a let's block, else the whole file.
	const reach = (declared: ReturnType<typeof declaredTarget>): Block => {
		if (declared === null || declared.keyword === "var") return file;
		return blockOf(tokens, declared.pattern ? matchingOpener(tokens, declared.at) : declared.at);
	};
	// The names of an import clause or a pattern whose braces close at tokens[close].
	const pattern = (close: number, block = file): void => {
		const open = matchingOpener(tokens, close);
		for (let at = open + 1; at < close; at++) {
			const name = tokens[at];
			if (
				name?.type !== "name" ||
				!(isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ","))
			) {
				continue;
			}
			const own = isName(name, "type") && tokens[at + 1]?.type === "name" ? at + 1 : at;
			const member = tokens[own]?.value ?? "";
			const renamed = isName(tokens[own + 1], "as") || isPunct(tokens[own + 1], ":");
			const local = renamed ? tokens[own + 2] : tokens[own];
			if (local?.type === "name") bind(local.value, member, block);
		}
	};
	for (const [k, token] of tokens.entries()) {
		const entry = token.type === "string" ? found[token.literal] : undefined;
		if (entry === undefined || !CHILD_MODULES.has(entry.value)) continue;
		if (isName(tokens[k - 1], FROM)) {
			let start = k - 2;
			while (start > 0 && !isName(tokens[start], IMPORT) && !isName(tokens[start], "export"))
				start--;
			if (!isName(tokens[start], IMPORT) || isName(tokens[start + 1], "type")) continue;
			for (let at = start + 1; at < k - 1; at++) {
				const name = tokens[at];
				if (isPunct(name, "}")) pattern(at);
				else if (name?.type === "name" && (at === start + 1 || isName(tokens[at - 1], "as"))) {
					if (isPunct(tokens[at - 2], "*") || at === start + 1) bind(name.value, null, file);
				}
			}
			continue;
		}
		const attributed =
			isName(tokens[k - 2], IMPORT) && !memberDot(tokens, k - 3) && isPunct(tokens[k + 1], ",");
		if (!isPunct(tokens[k - 1], "(") || (soleEnd(tokens, k) < 0 && !attributed)) continue;
		// The value that holds the module: the call, after an await and parentheses.
		let start = calleeStart(tokens, k - 1);
		while (isName(tokens[start - 1], "await") || isPunct(tokens[start - 1], "(")) start--;
		if (!isPunct(tokens[start - 1], "=") || isPunct(tokens[start - 2], "=")) continue;
		const declared = declaredTarget(tokens, start - 1);
		const target = tokens[declared === null ? start - 2 : declared.at];
		if (target?.type === "name") bind(target.value, null, reach(declared));
		else if (isPunct(target, "}")) {
			pattern(declared === null ? start - 2 : declared.at, reach(declared));
		}
	}
	// Patterns of a whole, and aliases, until no more names are bound.
	if (bindings.size === 0) return bindings;
	const registered = registers(tokens);
	for (let last = -1; last !== size; ) {
		last = size;
		for (const [k, token] of tokens.entries()) {
			if (token.type !== "name") continue;
			const dotted = memberDot(tokens, k - 1);
			const owner = dotted ? tokens[k - 2] : undefined;
			// The reference that ends here: a bound name, a whole's member by name, or a member of a
			// call that loads the module; and the function it holds, or null for the whole.
			let start = -1;
			let call: string | null = null;
			if (!dotted && bindings.has(token.value)) {
				const lead = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
				const own = rebinds(tokens, k) || imported(tokens, k) || exportedFrom(tokens, k);
				const held = childHeld(bindings, token.value, k);
				if (own || (isPunct(tokens[k + 1], ":") && lead) || held === null) continue;
				start = k;
				call = held.call;
			} else if (dotted && CHILD_CALLS.has(token.value)) {
				const whole =
					owner?.type === "name" &&
					!memberDot(tokens, k - 3) &&
					childHeld(bindings, owner.value, k)?.call === null;
				if (whole) start = k - 2;
				else if (isPunct(owner, ")") && childModuleCall(tokens, found, k - 2)) {
					start = calleeStart(tokens, k - 2);
				}
				call = token.value;
			}
			if (start < 0) continue;
			let read = readAt(tokens, found, names, start, k, registered);
			// A pattern of the whole: const { spawn } = cp.
			const eq = read.ref.start - 1;
			const declared = isPunct(tokens[eq], "=") ? declaredTarget(tokens, eq) : null;
			if (call === null && declared?.pattern === true && endsAfter(tokens, read.ref.end)) {
				if (isPunct(tokens[declared.at], "}")) pattern(declared.at, reach(declared));
				continue;
			}
			if (read.place !== "alias" && call !== null) {
				const promised = promisified(tokens, read.ref.start, read.ref.end);
				if (promised !== null) read = readAt(tokens, found, names, ...promised, registered);
			}
			if (read.place !== "alias" || read.name === null) continue;
			bind(read.name, call, blockOf(tokens, read.at), false, read.ref.mocked);
		}
	}
	return bindings;
}

// What a name is bound to in a block: a function of node:child_process by its name, or the module
// as a whole (null). One an import, a pattern or a load binds is read so in the whole file, but where
// an inner block binds the name (wide), and mocked says vi.mocked gave it.
interface ChildBinding {
	readonly call: string | null;
	readonly block: Block;
	readonly wide: boolean;
	readonly mocked: boolean;
}

// The function of a name whose bindings in one block don't agree: no function's name.
const DIFFERENT = "";

// What the name holds at tokens[at]: what the innermost of its blocks around it binds, else what one
// of its wide bindings does; null where none holds, and DIFFERENT where they don't agree.
function childHeld(
	bindings: ReadonlyMap<string, readonly ChildBinding[]>,
	name: string,
	at: number,
): Pick<ChildBinding, "call" | "mocked"> | null {
	const all = bindings.get(name) ?? [];
	const around = all.filter(({ block }) => block.start <= at && at <= block.end);
	const inner = Math.max(...around.map(({ block }) => block.start));
	const [first, ...rest] =
		around.length > 0
			? around.filter(({ block }) => block.start === inner)
			: all.filter(({ wide }) => wide);
	if (first === undefined) return null;
	const agreed = rest.every(({ call }) => call === first.call);
	return {
		call: agreed ? first.call : DIFFERENT,
		mocked: first.mocked && rest.every(({ mocked }) => mocked),
	};
}

// The call promisify(x), or util.promisify(x), whose one argument is tokens[s, e]: the call's first
// token and its ); null where tokens[s, e] is no such argument.
function promisified(tokens: readonly Token[], s: number, e: number): [number, number] | null {
	if (!isPunct(tokens[s - 1], "(") || !isPunct(tokens[e + 1], ")")) return null;
	const dotted = memberDot(tokens, s - 3);
	const own = dotted || spelled(tokens, "promisify");
	if (!isName(tokens[s - 2], "promisify") || !own) return null;
	return [dotted ? chainStart(tokens, s - 2) : s - 2, e + 1];
}

// The places a child process function, or node:child_process as a whole, may be read in besides a
// direct call: typeof, a comparison, a vi.mocked value's mock member, expect with a matcher that
// hands it to nothing, and an alias the reader follows.
const CHILD_PLACES: ReadonlySet<Place> = new Set(["typeof", "compare", "mock", "expect", "alias"]);

// A child process the module starts, as node:child_process's calls start one, whose program is
// node or a shell: each is reported (unread) unless it runs a module the reader reads, so placed: a
// fork, or a node child, whose script is a path made from a literal against import.meta.url, with
// no eval, print or stdin flag before it, its arguments after it (a fork's args) plain strings
// that load nothing (nodeArgsLoad), and no options but an object literal without env,
// execArgv, execPath or a spread, which could set what Node loads first. A shell given code is
// reported too: cmd, PowerShell or pwsh, a POSIX shell given a command string, its script on its
// input or arguments the reader can't read, a child whose options turn a shell on, and a command
// through exec or execSync that names node, holds an expansion or isn't a string the reader reads. A
// child is reported whatever it runs where a program it may start, or a program word of its command,
// is one the reader doesn't place (placedProgram), a wrapper or an interpreter, and so is git given
// config or a command by its words. Any other child given an eval, print or stdin flag among its
// options (codeFlag) is reported as node's would be, and so is one given any argument whose program
// the reader can't place, a value it can't name or a file named by a path, which may be node. Every
// other use of a child process function, or of the module as a whole, is reported but in
// CHILD_PLACES, a member by name (read as above) and the first argument of a keyed call: one held in
// a name the reader doesn't follow, called through .call, .apply, .bind, Reflect.apply, a wrapper or
// promisify, handed on, stored or exported.
function childUses(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	scripts: Set<number> = new Set(),
	runners: ReadonlyMap<string, string> = new Map(),
): Unplaced[] {
	const items: Unplaced[] = [];
	const bindings = childBindings(tokens, found, names, runners);
	const programs = programReader(tokens, found, bindings);
	const registered = registers(tokens);
	for (const [k, token] of tokens.entries()) {
		// A shell turned on for a child by options built elsewhere: { shell: true }.
		const shell = (token.type === "name" || token.type === "string") && token.value === "shell";
		const last = shell ? (writeOf(tokens, k)?.end ?? k) : k;
		const keyed =
			shell &&
			(isPunct(tokens[last + 1], ":") || assigns(tokens, last + 1)) &&
			isName(
				tokens[
					isPunct(tokens[last + 1], ":") || isPunct(tokens[last + 1], "=") ? last + 2 : last + 4
				],
				"true",
			);
		if (keyed) {
			items.push({ call: "shell", why: "unread", tokens: useText(text, tokens, k) });
			continue;
		}
		if (token.type !== "name") continue;
		const owner = memberDot(tokens, k - 1) ? tokens[k - 2] : undefined;
		const member = owner !== undefined;
		if (!CHILD_CALLS.has(token.value) && !bindings.has(token.value)) continue;
		// A name a declaration, an import clause or a pattern binds, a key, or a name of a clause that
		// names a module, isn't a use; an exported declaration's is.
		const lead = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
		const binding =
			!member &&
			(rebinds(tokens, k) ||
				imported(tokens, k) ||
				exportedFrom(tokens, k) ||
				(isPunct(tokens[k + 1], ":") && lead));
		const exported = !member && exportedName(tokens, k);
		if (binding && !exported) continue;
		const bound = member ? null : childHeld(bindings, token.value, k);
		if (bound?.call === DIFFERENT) {
			items.push({ call: token.value, why: "unread", tokens: useText(text, tokens, k) });
			continue;
		}
		if (bound?.call === null) {
			const read = readAt(tokens, found, names, k, k, registered);
			const placed = read.place === "member" && !read.ref.wrapped;
			const known = CHILD_PLACES.has(read.place) || keyedCall(tokens, found, k, k) !== null;
			if (exported || (!placed && !known)) {
				items.push({ call: token.value, why: "unread", tokens: useText(text, tokens, k) });
			}
			continue;
		}
		const direct = member && isPunct(owner, ")") && childModuleCall(tokens, found, k - 2);
		const whole =
			owner?.type === "name" &&
			!memberDot(tokens, k - 3) &&
			childHeld(bindings, owner.value, k)?.call === null;
		const call = member ? (direct || whole ? token.value : null) : (bound?.call ?? null);
		if (call === null || !CHILD_CALLS.has(call)) continue;
		const start = direct ? calleeStart(tokens, k - 2) : chainStart(tokens, k);
		const read = readAt(tokens, found, names, start, k, registered);
		// promisify(f) takes f's arguments: called in place, its call is read as f's; held by a plain
		// const, the name is followed (childBindings).
		const promised = promisified(tokens, read.ref.start, read.ref.end);
		const after =
			promised === null ? undefined : readAt(tokens, found, names, ...promised, registered);
		const open = read.place === "call" ? read.at : after?.place === "call" ? after.at : -1;
		const held = after?.place === "alias";
		if (open < 0 || exported) {
			// A vi.mocked(f) alias's mock members, as vi.mocked(f)'s own.
			const mocks = read.place === "member" && /^mock/.test(read.name ?? "");
			const mock = bound?.mocked === true && mocks;
			if (exported || (!CHILD_PLACES.has(read.place) && !held && !mock)) {
				items.push({ call, why: "unread", tokens: useText(text, tokens, k) });
			}
			continue;
		}
		const { args, close } = argumentsOf(tokens, open);
		const [first, second, third] = args;
		const report = (): void => {
			const written = rendered(text, tokens, calleeStart(tokens, open), close + 1);
			items.push({ call, why: "unread", tokens: written });
		};
		// A spread hands the call arguments the reader can't place: a program and its words among them.
		if (args.some(([from]) => isPunct(tokens[from], ".") && isPunct(tokens[from + 2], "."))) {
			report();
			continue;
		}
		if (call === "exec" || call === "execSync") {
			const only =
				first !== undefined && first[1] === step(tokens, first[0]) ? tokens[first[0]] : undefined;
			const command = only?.type === "string" ? found[only.literal] : undefined;
			const line = command?.value ?? "";
			const unread = command === undefined || command.computed === true;
			const options = second === undefined ? -2 : optionLiteral(tokens, second[0], second[1]);
			const shell =
				options >= 0 &&
				argumentsOf(tokens, options).args.some(([from]) => tokens[from]?.value === "shell");
			if (unread || commandCode(line)) report();
			else if (options === -1 || shell) report();
			else if (options >= 0 && childEnv(tokens, found, options, false)) report();
			// An object where exec takes its callback, which only a cast lets stand there.
			else if (third !== undefined && objectWithin(tokens, third)) report();
			continue;
		}
		if (call === "fork") {
			const listed = second !== undefined && isPunct(tokens[second[0]], "[");
			const options = listed ? third : second;
			if (first === undefined || !placedScript(tokens, first) || !plainOptions(tokens, options))
				report();
			else if (listed && nodeArgsLoad(tokens, found, second, 0)) report();
			else for (const at of scriptUrls(tokens, first)) scripts.add(at);
			continue;
		}
		// spawn(command, options) takes options second: an object, so not an array the reader reads.
		const listed =
			second !== undefined &&
			(isPunct(tokens[second[0]], "[") || programs.words(second[0], second[1]) !== null);
		const options = third ?? (listed ? undefined : second);
		// A function's name holds no options second; third, Node reads its own properties as them.
		const callback =
			third === undefined
				? options !== undefined && callbackAt(tokens, options)
				: functionAt(tokens, third[0], third[1]);
		// execFile(file, options, callback) takes its options second where a callback stands third.
		const settings = !callback ? options : listed || third === undefined ? undefined : second;
		if (shellOption(tokens, settings)) {
			report();
			continue;
		}
		const programNames = first === undefined ? [] : programs.names(first[0], first[1]);
		const words = second === undefined ? null : programs.words(second[0], second[1]);
		// Every program the call may start must be one the reader places, one beside node among them.
		if (!programNames.every(placedProgram)) {
			report();
			continue;
		}
		if (!programNames.some((name) => name === NODE_PATH || NODE_NAME.test(name))) {
			// A shell or an interpreter runs code its arguments or its input give it, and a wrapper the
			// program its words name, which the reader doesn't read through; any program given an eval,
			// print or stdin flag among its options may be node, and so may one the reader can't place,
			// which any argument (an argument list with a word, or one it can't read) may then make load
			// a module no reader reads; a word that names node, an interpreter or a shell may run it; and
			// git may run a command its words give it (gitCode).
			const runs = programNames.some(
				(name) => SHELL_NAME.test(name) || INTERPRETER_NAME.test(name) || wrapperName(name),
			);
			const flagged = codeFlag(words);
			// git's words: the list, none where the second argument is its options, or null for a list
			// the reader can't read.
			const argv = listed ? words : settings === second ? [] : null;
			const git = programNames.some((name) => GIT_NAME.test(name)) && gitCode(argv);
			const given =
				second !== undefined &&
				words?.length !== 0 &&
				(listed || (third !== undefined && optionLiteral(tokens, second[0], second[1]) < 0));
			const unplaced = given && programNames.includes(UNPLACED_PROGRAM);
			const literal = settings === undefined ? -1 : optionLiteral(tokens, settings[0], settings[1]);
			const anywhere = programNames.includes(UNPLACED_PROGRAM);
			const env = literal >= 0 && childEnv(tokens, found, literal, anywhere);
			// A program the reader can't place may be node, which runs its stdin as code (childStdin).
			const piped = call === "spawn" || call === "execFile";
			const stdin = anywhere && childStdin(tokens, found, settings, piped);
			// Beside other options third, Node takes a second argument as the options unless it is a
			// list, undefined, null or a callback, so any other is read as them.
			const beside = !callback && !listed && second !== undefined;
			const early = beside && !optionless(tokens, second) ? second : null;
			const unread =
				early !== null &&
				(shellOption(tokens, early) ||
					childEnv(tokens, found, optionLiteral(tokens, early[0], early[1]), anywhere) ||
					(anywhere && childStdin(tokens, found, early, piped)));
			if (unread) {
				report();
				continue;
			}
			if (runs || flagged || unplaced || env || git || stdin || wordsCode(words)) report();
			continue;
		}
		if (
			second === undefined ||
			!isPunct(tokens[second[0]], "[") ||
			argumentsOf(tokens, second[0]).close !== second[1] - 1
		) {
			report();
			continue;
		}
		const script = argumentsOf(tokens, second[0]).args[0];
		if (script === undefined || !placedScript(tokens, script) || !plainOptions(tokens, third))
			report();
		else if (nodeArgsLoad(tokens, found, second, 1)) report();
		else for (const at of scriptUrls(tokens, script)) scripts.add(at);
	}
	return items;
}

// A variable's name as a child's environment may set it without a reader taking another name for it.
const PLAIN_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The stdio values that leave a child's stdin closed or the parent's, and those that make it a
// pipe.
const STDIN_SHUT = new Set(["ignore", "inherit"]);
const STDIN_PIPE = new Set(["pipe", "overlapped"]);

// Whether a child's stdin may take what the module gives it, for a program that may be node, which
// runs its stdin as code: an input option; a stdio whose stdin the reader can't read as closed, the
// parent's or a pipe; and a pipe, by stdio or by default, where the call hands the module its end
// (`piped`: spawn and execFile). The options are tokens[range], or none.
function childStdin(
	tokens: readonly Token[],
	found: readonly Scanned[],
	options: readonly [number, number] | undefined,
	piped: boolean,
): boolean {
	const open = options === undefined ? -1 : optionLiteral(tokens, options[0], options[1]);
	let stdin = "pipe";
	for (const [from, to] of open < 0 ? [] : argumentsOf(tokens, open).args) {
		const key = tokens[from]?.type === "punct" ? null : wordAt(tokens, found, from);
		if (key === "input") return true;
		if (key !== "stdio") continue;
		stdin = isPunct(tokens[from + 1], ":") ? stdinOf(tokens, found, from + 2, to) : "";
	}
	if (STDIN_SHUT.has(stdin)) return false;
	return !STDIN_PIPE.has(stdin) || piped;
}

// The stdin of a child's stdio value, tokens[start, end): a string the reader reads, alone or first
// in an array literal, where null or no first entry is a pipe; "" for any other value, undefined too,
// a name the file may bind.
function stdinOf(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
): string {
	const [from, to] = valueWithin(tokens, start, end - 1);
	const entry = (at: number, last: number): string => {
		const token = tokens[at];
		if (last !== at || token === undefined) return "";
		if (token.type === "string") return wordAt(tokens, found, at) ?? "";
		return isName(token, "null") ? "pipe" : "";
	};
	if (!isPunct(tokens[from], "[")) return entry(from, to);
	if (argumentsOf(tokens, from).close !== to) return "";
	const [first] = argumentsOf(tokens, from).args;
	return first === undefined ? "pipe" : entry(first[0], first[1] - 1);
}

// Whether a child's options, the object literal whose { is tokens[open], give it an environment
// that may set what its program loads first, where a name runs from or code its program runs: any
// env the reader can't read in full (envUnread); and for a program the reader can't place, which may
// be node, any env.
function childEnv(
	tokens: readonly Token[],
	found: readonly Scanned[],
	open: number,
	unplaced: boolean,
): boolean {
	for (const [from, to] of argumentsOf(tokens, open).args) {
		if (tokens[from]?.type === "punct" || wordAt(tokens, found, from) !== "env") continue;
		if (unplaced) return true;
		const shorthand = to === from + 1 && tokens[from]?.type === "name";
		if (!shorthand && !isPunct(tokens[from + 1], ":")) return true;
		if (envUnread(tokens, found, shorthand ? from : from + 2, to, 0)) return true;
	}
	return false;
}

// Whether a child's env, tokens[start, end), may set a variable no reader here sees, or one of
// LOADING_VARIABLES: anything but process.env, or an object literal whose members are each a plain
// key that names a variable none of those is, or a spread of such a value; each read past the
// parentheses, casts and non-null assertions around it, and through the one const declaration of a
// name the file uses nowhere else. A computed key, a __proto__ key, an accessor, a method, a call
// (an env built elsewhere) or any other value is one the reader can't read.
function envUnread(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
	depth: number,
): boolean {
	if (depth > 8) return true;
	const [from, to] = valueWithin(tokens, start, end - 1);
	if (to === from + 2 && isName(tokens[from], "process") && isName(tokens[to], "env")) {
		const sites = bindingSites(tokens, "process");
		const global = sites.every((site) => processImport(tokens, found, site));
		return !global || !isPunct(tokens[from + 1], ".");
	}
	if (isPunct(tokens[from], "{") && argumentsOf(tokens, from).close === to) {
		return argumentsOf(tokens, from).args.some(([s, e]) => {
			if (isPunct(tokens[s], ".") && isPunct(tokens[s + 2], ".")) {
				return envUnread(tokens, found, s + 3, e, depth + 1);
			}
			const name = tokens[s]?.type === "punct" ? null : wordAt(tokens, found, s);
			const plain = isPunct(tokens[s + 1], ":") || (e === s + 1 && tokens[s]?.type === "name");
			if (name === null || !plain || name === "__proto__") return true;
			return !PLAIN_VARIABLE.test(name) || LOADING_VARIABLES.test(name);
		});
	}
	const value = to === from ? onlyConst(tokens, from) : null;
	return value === null || envUnread(tokens, found, value[0], value[1], depth + 1);
}

// Whether the binding of a name at tokens[at] is an import clause's of node:process as a whole: its
// default import, or a namespace import (* as process).
function processImport(tokens: readonly Token[], found: readonly Scanned[], at: number): boolean {
	const whole =
		isName(tokens[at - 1], IMPORT) ||
		(isName(tokens[at - 1], "as") && isPunct(tokens[at - 2], "*"));
	if (!imported(tokens, at) || !whole) return false;
	let k = at;
	while (k < tokens.length && !isName(tokens[k], FROM) && !isPunct(tokens[k], ";")) k++;
	const source = tokens[k + 1];
	if (!isName(tokens[k], FROM) || source?.type !== "string") return false;
	return ["process", "node:process"].includes(found[source.literal]?.value ?? "");
}

// The value, tokens[from, to), of the one const declaration of the name at tokens[at], where the
// declaration's block holds the use and the file uses the name nowhere else in it; null for a name
// bound any other way, or used again.
function onlyConst(tokens: readonly Token[], at: number): [number, number] | null {
	const name = tokens[at];
	if (name?.type !== "name") return null;
	const declared = tokens.findIndex(
		(token, k) =>
			isName(token, name.value) &&
			isName(tokens[k - 1], "const") &&
			k < at &&
			blockOf(tokens, k).start <= at &&
			at <= blockOf(tokens, k).end,
	);
	if (declared < 0) return null;
	const block = blockOf(tokens, declared);
	// An object's key by the same name, or a member's, is no use of it; a shorthand is, and so is the
	// declaration, whose type a colon may follow.
	const uses = tokens.filter(
		(token, k) =>
			k >= block.start &&
			k <= block.end &&
			isName(token, name.value) &&
			!memberDot(tokens, k - 1) &&
			!isPunct(tokens[k - 1], "#") &&
			(k === declared || !(isPunct(tokens[k + 1], ":") && !branched(tokens, k))),
	);
	if (uses.length !== 2 || bindingSites(tokens, name.value).length !== 1) return null;
	const equals = typed(tokens, declared + 1);
	if (!isPunct(tokens[equals], "=")) return null;
	return [equals + 1, valueEnd(tokens, equals + 1)];
}

// Whether a word names node, an interpreter or a shell: by the shells' family where it names a file
// by a path or an extension (./x.sh), and by the shells' own names otherwise.
function namesNodeOrShell(word: string): boolean {
	const name = segmentOf(word);
	if (NODE_NAME.test(name) || INTERPRETER_NAME.test(name)) return true;
	return /[\\/.:]/.test(word) ? SHELL_NAME.test(name) : SHELL_WORDS.test(name);
}

// Whether a child's words may run node, an interpreter or a shell on code no reader reads: a word
// that names one, wherever it stands, as a program's option runs it, and a word that holds a
// command line naming node or a shell.
function wordsCode(words: readonly string[] | null): boolean {
	return (words ?? []).some(
		(word) =>
			word !== UNPLACED_PROGRAM &&
			((!word.startsWith("-") && namesNodeOrShell(word)) ||
				(/[\s\u0085\u180e]/.test(word) && shellCode(word))),
	);
}

// The { of options that load or redirect, tokens[start, end) (a Vite call's config, a child's
// options): an object literal whose members are each a key, by a name or a string, and its value or
// a shorthand, with no spread, computed key, accessor, method or __proto__ key, in place or bound by
// the one const declaration of a name the file uses nowhere else; -1 for any other value.
function optionLiteral(tokens: readonly Token[], start: number, end: number): number {
	const plain = (open: number): boolean =>
		argumentsOf(tokens, open).args.every(([from, to]) => {
			const key = tokens[from];
			if (key === undefined || (key.type !== "name" && key.type !== "string")) return false;
			if (key.value === "__proto__" || (key.type === "string" && step(tokens, from) !== from + 1)) {
				return false;
			}
			return (to === from + 1 && key.type === "name") || isPunct(tokens[from + 1], ":");
		});
	if (isPunct(tokens[start], "{") && argumentsOf(tokens, start).close === end - 1) {
		return plain(start) ? start : -1;
	}
	const name = end === start + 1 ? tokens[start] : undefined;
	if (name?.type !== "name") return -1;
	// The const declaration whose block holds the use, and the name's uses in that block, after a
	// rest's or a spread's dots (...name) among them.
	const declared = tokens.findIndex(
		(token, k) =>
			isName(token, name.value) &&
			isName(tokens[k - 1], "const") &&
			k < start &&
			blockOf(tokens, k).start <= start &&
			start <= blockOf(tokens, k).end,
	);
	if (declared < 0) return -1;
	const block = blockOf(tokens, declared);
	const uses = tokens.filter(
		(token, k) =>
			k >= block.start &&
			k <= block.end &&
			isName(token, name.value) &&
			!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")),
	);
	if (uses.length !== 2) return -1;
	const open = typed(tokens, declared + 1) + 1;
	if (!isPunct(tokens[open - 1], "=") || !isPunct(tokens[open], "{")) return -1;
	if (!endsAfter(tokens, argumentsOf(tokens, open).close)) return -1;
	return plain(open) ? open : -1;
}

// Whether a child's argument, tokens[range], is a callback: a function written in place, or a name
// whose one binding in the file is a function's, by its declaration or by a const, in a block that
// holds the use.
function callbackAt(tokens: readonly Token[], range: readonly [number, number]): boolean {
	if (functionAt(tokens, range[0], range[1])) return true;
	const name = range[1] === range[0] + 1 ? tokens[range[0]] : undefined;
	const [site, ...more] = name?.type === "name" ? bindingSites(tokens, name.value) : [];
	if (site === undefined || more.length > 0) return false;
	const block = blockOf(tokens, site);
	if (range[0] < block.start || range[0] > block.end) return false;
	if (isName(tokens[site - 1], "function")) return true;
	if (!isName(tokens[site - 1], "const")) return false;
	const start = typed(tokens, site + 1) + 1;
	return functionAt(tokens, start, valueEnd(tokens, start));
}

// Whether a child's second argument, tokens[range], holds neither a list nor options: undefined,
// null or a callback.
function optionless(tokens: readonly Token[], range: readonly [number, number]): boolean {
	const word = range[1] === range[0] + 1 ? tokens[range[0]] : undefined;
	return isName(word, "undefined") || isName(word, "null") || callbackAt(tokens, range);
}

// Whether an argument, tokens[range], is an object past the parentheses and casts around it: a
// literal, or a name bound to one optionLiteral reads.
function objectWithin(tokens: readonly Token[], range: readonly [number, number]): boolean {
	const [from, to] = valueWithin(tokens, range[0], range[1] - 1);
	return isPunct(tokens[from], "{") || optionLiteral(tokens, from, to + 1) >= 0;
}

// Whether a child's options, tokens[range], are options optionLiteral reads whose shell key is
// anything but false, which runs the child's command line through a shell, or options it can't
// read.
function shellOption(
	tokens: readonly Token[],
	range: readonly [number, number] | undefined,
): boolean {
	if (range === undefined) return false;
	const open = optionLiteral(tokens, range[0], range[1]);
	if (open < 0) return true;
	return argumentsOf(tokens, open).args.some(([from, to]) => {
		const key = tokens[from];
		if (key === undefined || key.value !== "shell" || key.type === "punct") return false;
		return !(
			to === from + 3 &&
			isPunct(tokens[from + 1], ":") &&
			isName(tokens[from + 2], "false")
		);
	});
}

// What a child's program and its arguments may be, by the module's bindings. names(start, end): the
// last segment of each file the value may name, a literal's, a template's past its last
// substitution, a path.join or path.resolve call's last literal argument's and each branch's of a
// conditional or a fallback, through parentheses, casts and names the module binds to one, with
// NODE_PATH for Node's own path (NODE_MEMBERS by name or by a string key, of the global object's
// process or of a name bound to it or to its argv, and a name a pattern or an import binds to one,
// where a const or an import of node:process binds that name and nothing else in the file does),
// and UNPLACED_PROGRAM for a value that is none of these, and beside each file named by a path,
// which the reader doesn't read and the module may have made or copied there. words(start, end): the
// strings of an array literal, or of a name bound once to one, through spreads of such names,
// UNPLACED_PROGRAM for any other element; null where the value is no such array, or a use of the
// name may change it, as any call given it may but one of `children` (childBindings).
function programReader(
	tokens: readonly Token[],
	found: readonly Scanned[],
	children: ReadonlyMap<string, readonly ChildBinding[]> = new Map(),
): {
	readonly names: (start: number, end: number) => readonly string[];
	readonly words: (start: number, end: number) => readonly string[] | null;
} {
	const bound = new Map<string, number[]>();
	// The names that read as Node's own path, process and its argv, whatever else they may hold: each
	// bound by a const declaration or an import, and by nothing else in the file (sole). A name bound
	// any other way reads as the values it is bound to.
	const nodeNames = new Set<string>();
	const processNames = new Set<string>();
	const argvNames = new Set<string>();
	const processes = new Set(["process", "node:process"]);
	// The bindings the reader reads, each name's token: a declaration or an assignment of a value, a
	// pattern's name of process or of its argv, and an import of node:process; with the block a
	// declaration holds in. A name any other binding binds (a parameter, another pattern, a loop's
	// or a catch's binding, a destructuring target) is one the reader can't read.
	const read = new Set<number>();
	const scopes = new Map<number, Block>();
	const take = (at: number, block?: Block): void => {
		read.add(at);
		if (block !== undefined) scopes.set(at, block);
	};
	const whole: Block = { start: 0, end: tokens.length };
	// The block a declaration holds in: a var's function body, or the whole file at its top level, as
	// var hoists it; a let's or a const's braces.
	const holdsIn = (site: number, keyword: string): Block => {
		if (keyword !== "var") return blockOf(tokens, site);
		for (let open = openerBefore(tokens, site); open >= 0; open = openerBefore(tokens, open)) {
			if (functionBody(tokens, open)) return { start: open, end: argumentsOf(tokens, open).close };
		}
		return whole;
	};
	// The block a binding the reader doesn't read holds in: a declaration's (a loop head's, its
	// loop), a parameter's or a catch binding's function or block, a declared pattern's; an import
	// or an assignment, which may write a name declared anywhere, holds in the whole file.
	const reach = (site: number): Block => {
		const keyword = tokens[site - 1];
		if (isName(keyword, "var")) return holdsIn(site, "var");
		if (isName(keyword, "const") || isName(keyword, "let")) {
			return isPunct(tokens[openerBefore(tokens, site)], "(")
				? scopeOf(tokens, site)
				: blockOf(tokens, site);
		}
		if (isName(keyword, "function") || isName(keyword, "class")) return blockOf(tokens, site);
		if (typedLater(tokens, site)) return holdsIn(site, typedLater(tokens, site) ?? "");
		const written = writeAfter(tokens, site) !== null || writtenPast(tokens, site);
		if (imported(tokens, site) || written) return whole;
		for (let open = openerBefore(tokens, site); open >= 0; open = openerBefore(tokens, open)) {
			const lead = tokens[open - 1];
			if (isPunct(tokens[open], "(")) {
				const close = argumentsOf(tokens, open).close;
				const arrow = isPunct(tokens[close + 1], "=") && isPunct(tokens[close + 2], ">");
				const body = isPunct(tokens[close + 1], "{") || bodyAfter(tokens, close) >= 0;
				if (arrow || (body && !statementHead(tokens, open))) return scopeOf(tokens, site);
			} else if (["const", "let", "var"].some((word) => isName(lead, word))) {
				return blockOf(tokens, open);
			} else if (typedLater(tokens, open)) return holdsIn(open, typedLater(tokens, open) ?? "");
			if (blockAt(tokens, open)) break;
		}
		return whole;
	};
	const within = (block: Block | undefined, at: number): boolean =>
		block !== undefined && block.start <= at && at <= block.end;
	const sitesAt = (at: number): number[] => bindingSites(tokens, tokens[at]?.value ?? "");
	// Whether the binding at tokens[at] is the only one the file gives its name; and whether the one
	// binding of a name read so holds where tokens[at] uses it.
	const sole = (at: number): boolean => sitesAt(at).length === 1;
	const holds = (at: number): boolean => within(scopes.get(sitesAt(at)[0] ?? -1), at);
	// Whether a pattern's entry from tokens[at] on has a default, which its name may hold instead.
	const defaulted = (at: number): boolean =>
		tokens.slice(at, valueEnd(tokens, at)).some((token) => isPunct(token, "="));
	// Whether tokens[start, end) is process: the global object's, by its member or by the name where no
	// binding of it holds, or a name bound to it.
	const processAt = (start: number, end: number): boolean => {
		const k = pastGlobals(tokens, start);
		const name = tokens[k];
		if (end !== k + 1 || name?.type !== "name") return false;
		if (k > start) return name.value === "process";
		if (processNames.has(name.value) && holds(k)) return true;
		return name.value === "process" && !sitesAt(k).some((site) => within(reach(site), k));
	};
	// The entries of a pattern of process, whose braces close at tokens[close], in a const's or an
	// import clause's block: its own, not those of a pattern in it.
	const processPattern = (close: number, block: Block): void => {
		const open = matchingOpener(tokens, close);
		for (let at = open + 1; at < close; at++) {
			const lead = isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",");
			const key = tokens[at];
			if (!lead || key?.type !== "name" || openerBefore(tokens, at) !== open) continue;
			const renamed = isName(tokens[at + 1], "as") || isPunct(tokens[at + 1], ":");
			const local = renamed ? tokens[at + 2] : key;
			const reads = key.value === "argv" || NODE_MEMBERS.has(key.value);
			if (reads && defaulted(at)) continue;
			if (key.value === "argv" && isPunct(local, "[") && tokens[at + 3]?.type === "name") {
				if (!sole(at + 3)) continue;
				nodeNames.add(tokens[at + 3]?.value ?? "");
				take(at + 3, block);
			} else if (local?.type !== "name" || (reads && !sole(renamed ? at + 2 : at))) continue;
			else if (key.value === "argv") argvNames.add(local.value);
			else if (NODE_MEMBERS.has(key.value)) nodeNames.add(local.value);
			take(renamed ? at + 2 : at, block);
		}
	};
	for (const [k, token] of tokens.entries()) {
		if (token.type === "string" && processes.has(found[token.literal]?.value ?? "")) {
			if (!isName(tokens[k - 1], FROM)) continue;
			let start = k - 2;
			while (start > 0 && !isName(tokens[start], IMPORT)) start--;
			// A type's import binds nothing where the module runs.
			const type = isName(tokens[start + 1], "type") && start + 2 !== k - 1;
			if (type && !isPunct(tokens[start + 2], ",")) continue;
			for (let at = start + 1; at < k - 1; at++) {
				const name = tokens[at];
				if (isPunct(name, "}")) processPattern(at, whole);
				else if (name?.type === "name" && (at === start + 1 || isName(tokens[at - 1], "as"))) {
					if (isPunct(tokens[at - 2], "*") || at === start + 1) {
						if (!sole(at)) continue;
						processNames.add(name.value);
						take(at, whole);
					}
				}
			}
			continue;
		}
		const declared = ["const", "let", "var"].some((word) => isName(tokens[k - 1], word));
		const equals = declared && token.type === "name" ? typed(tokens, k + 1) : k + 1;
		const value = equals + 1;
		if (!isPunct(tokens[equals], "=") || isPunct(tokens[value], "=") || isPunct(tokens[value], ">"))
			continue;
		const end = valueEnd(tokens, value);
		const argv =
			processAt(value, end - 2) && memberDot(tokens, end - 2) && isName(tokens[end - 1], "argv");
		// A declaration in a loop's head holds in the loop alone, and an assignment the reader reads
		// is a statement of its own: a parameter's or a pattern's default binds something else.
		const own = !memberDot(tokens, k - 1) && !isPunct(tokens[k - 1], "#");
		const headed = isPunct(tokens[openerBefore(tokens, k)], "(");
		const target = declared ? null : declaredTarget(tokens, equals);
		const declarator = own && (declared || target?.at === k);
		const keyword = declared ? (tokens[k - 1]?.value ?? "") : (target?.keyword ?? "");
		const lead = tokens[k - 1];
		const statement =
			k === 0 ||
			isPunct(lead, ";") ||
			isPunct(lead, "}") ||
			(isPunct(lead, "{") && blockAt(tokens, k - 1)) ||
			(token.line && endsValue(tokens, k - 1));
		if (token.type === "name") {
			bound.set(token.value, [...(bound.get(token.value) ?? []), value]);
			const constant = keyword === "const" && declarator;
			if (constant && processAt(value, end) && sole(k)) processNames.add(token.value);
			if (constant && argv && sole(k)) argvNames.add(token.value);
			if (declarator && !headed) take(k, holdsIn(k, keyword));
			else if (own && !declarator && statement) take(k);
		} else if (keyword === "const" && declarator) {
			// A const's pattern: a let's, a parameter's or an assignment's may hold another value.
			const open = matchingOpener(tokens, k);
			if (isPunct(tokens[openerBefore(tokens, open)], "(")) continue;
			if (isPunct(token, "}") && processAt(value, end)) {
				processPattern(k, blockOf(tokens, open));
			} else if (isPunct(token, "]")) {
				if (defaulted(open + 1)) continue;
				const first = tokens[open + 1];
				const name = tokens[value]?.value ?? "";
				const named = end === value + 1 && argvNames.has(name) && holds(value);
				if ((argv || named) && first?.type === "name" && sole(open + 1)) {
					nodeNames.add(first.value);
					take(open + 1, blockOf(tokens, k));
				}
			}
		}
	}
	// The places the file binds each name, by the name: those the reader reads and every other.
	const sites = new Map<string, readonly number[]>();
	const sitesOf = (name: string): readonly number[] => {
		const known = sites.get(name);
		if (known !== undefined) return known;
		const found = tokens.flatMap((token, k) =>
			isName(token, name) &&
			!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) &&
			!isPunct(tokens[k - 1], "#") &&
			(read.has(k) ||
				(!memberKey(tokens, k) &&
					(rebinds(tokens, k, true) || writtenPast(tokens, k) || imported(tokens, k))))
				? [k]
				: [],
		);
		sites.set(name, found);
		return found;
	};
	// The bindings of a name that hold where tokens[use] stands, each a binding's token.
	const holding = (name: string, use: number): number[] =>
		sitesOf(name).filter((site) => {
			const block = scopes.get(site) ?? reach(site);
			return block.start <= use && use <= block.end;
		});
	// Whether the name a use at tokens[use] reads holds what the reader read of it: every binding of
	// it that holds there is one the reader reads, and a declaration of them holds the use.
	const plainAt = (name: string, use: number): boolean => {
		const bindings = holding(name, use);
		if (bindings.some((site) => !read.has(site))) return false;
		return bindings.some((site) => scopes.has(site));
	};
	// The binding of a name that holds at tokens[at] with the narrowest block; -1 for none.
	const innermost = (name: string, at: number): number => {
		let found = -1;
		let start = -1;
		for (const site of holding(name, at)) {
			const block = scopes.get(site) ?? reach(site);
			if (block.start > start) [found, start] = [site, block.start];
		}
		return found;
	};
	// Whether the call whose callee ends at tokens[at] is a child process function's: by a name the
	// file binds once, in an import clause, to one or, for a member by name, to the whole module. Any
	// other callee may be a function or a method of the file's own, whatever its name.
	const startsChild = (at: number): boolean => {
		const member = memberDot(tokens, at - 1);
		const name = member ? at - 2 : at;
		if (memberDot(tokens, name - 1) || isPunct(tokens[name - 1], "#")) return false;
		if (!sole(name) || !imported(tokens, sitesAt(name)[0] ?? -1)) return false;
		const held = childHeld(children, tokens[name]?.value ?? "", name)?.call;
		if (member) return held === null && CHILD_CALLS.has(tokens[at]?.value ?? "");
		return CHILD_CALLS.has(held ?? "");
	};
	// Whether a module may change the array a name holds at tokens[use]: any use, in the block of the
	// declaration that holds there and where that declaration holds, of the name but that one, a
	// member read by a name of ARRAY_READS that hands the array to no callback that may change it
	// (handsArray), and a keyed member that changes nothing (keyedChange), neither written nor
	// deleted, a spread, and the argument list of another child's call (startsChild).
	const changed = (name: string, use: number): boolean => {
		const declaration = innermost(name, use);
		const block = scopes.get(declaration);
		if (block === undefined) return true;
		return tokens.some((token, k) => {
			if (k < block.start || k > block.end) return false;
			if (k === use || !isName(token, name) || sitesOf(name).includes(k)) return false;
			if (isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) return false;
			if (isPunct(tokens[k - 1], "#") || innermost(name, k) !== declaration) return false;
			if (isPunct(tokens[k - 1], ".") && isPunct(tokens[k - 3], ".")) return false;
			const member = tokens[k + 2];
			if (isPunct(tokens[k + 1], ".") && member?.type === "name") {
				const reads = ARRAY_READS.has(member.value) && !handsArray(tokens, k + 2);
				return !reads || memberWritten(tokens, k + 2);
			}
			if (isPunct(tokens[k + 1], "[")) {
				const close = argumentsOf(tokens, k + 1).close;
				const key = close === k + 3 ? tokens[k + 2] : undefined;
				const index = key?.type === "value" && /^\d/.test(key.value);
				const word =
					key?.type === "string"
						? wordAt(tokens, found, k + 2)
						: index
							? String(Number(key.value))
							: null;
				const keys = word === null ? null : [word];
				if (deleted(tokens, close)) return true;
				return keyedChange(tokens, keys, close) || memberWritten(tokens, close);
			}
			const open = openerBefore(tokens, k);
			const listed = argumentsOf(tokens, open).args[1];
			const child = isPunct(tokens[open], "(") && startsChild(open - 1);
			return !(child && listed?.[0] === k && listed[1] === k + 1);
		});
	};
	// Whether tokens[start, end) is Node's own path: one of NODE_MEMBERS or NODE_VARIABLES, by name,
	// by a string key or by at(0), of process or of a name bound to process.argv.
	const nodeValue = (start: number, end: number): boolean => {
		let k = pastGlobals(tokens, start);
		const base = tokens[k];
		const path: string[] = [];
		if (k === start && argvNames.has(base?.value ?? "") && holds(k)) path.push("argv");
		else if (!processAt(start, k + 1)) return false;
		for (k++; k < end; ) {
			if (isPunct(tokens[k], "!") && !isPunct(tokens[k + 1], "=")) {
				k++;
				continue;
			}
			if (isPunct(tokens[k], "?") && isPunct(tokens[k + 1], ".")) k++;
			const name = tokens[k + 1];
			if (isPunct(tokens[k], ".") && name?.type === "name") {
				if (name.value === "at" && isPunct(tokens[k + 2], "(")) {
					// One number or one string is read, and any other index is some other element's.
					const { args, close } = argumentsOf(tokens, k + 2);
					const [first = [k, k]] = args;
					const whole = args.length === 1 && first[1] === step(tokens, first[0]);
					const only = whole ? tokens[first[0]] : undefined;
					const string = only?.type === "string" ? wordAt(tokens, found, first[0]) : null;
					const index = only?.type === "value" ? only.value : string;
					path.push(index !== null && Number(index) === 0 ? "0" : "at");
					k = close + 1;
					continue;
				}
				path.push(name.value);
				k += 2;
				continue;
			}
			if (!isPunct(tokens[k], "[") || argumentsOf(tokens, k).close !== k + 2) return false;
			const key = tokens[k + 1];
			if (key?.type === "string") path.push(wordAt(tokens, found, k + 1) ?? "[computed]");
			else if (key?.type === "value") path.push(String(Number(key.value)));
			else return false;
			k += 3;
		}
		const member = path.join(" ");
		return NODE_MEMBERS.has(member) || NODE_VARIABLES.test(member);
	};
	const names = (start: number, end: number, depth = 0): readonly string[] => {
		if (depth > 8) return [UNPLACED_PROGRAM];
		let from = start;
		let to = end;
		for (;;) {
			if (isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to - 1) {
				from++;
				to--;
				continue;
			}
			const cast = topLevel(
				tokens,
				from,
				to,
				(token, at) =>
					at > from &&
					(isName(token, "as") || isName(token, "satisfies")) &&
					!memberDot(tokens, at - 1),
			);
			if (cast > from) {
				if (!typeAlone(tokens, cast + 1, to)) return [UNPLACED_PROGRAM];
				to = cast;
			} else if (isPunct(tokens[to - 1], "!") && to - 1 > from) to--;
			else break;
		}
		if (from >= to) return [UNPLACED_PROGRAM];
		const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
		if (question >= from) {
			const colon = colonOf(tokens, question, to);
			if (colon < 0) return [UNPLACED_PROGRAM];
			return [...names(question + 1, colon, depth + 1), ...names(colon + 1, to, depth + 1)];
		}
		const fallback = topLevel(
			tokens,
			from,
			to,
			(token, at) =>
				at > from &&
				((isPunct(token, "?") && isPunct(tokens[at + 1], "?")) ||
					(isPunct(token, "|") && isPunct(tokens[at + 1], "|"))),
		);
		if (fallback > from) {
			return [...names(from, fallback, depth + 1), ...names(fallback + 2, to, depth + 1)];
		}
		const only = to === step(tokens, from) ? tokens[from] : undefined;
		if (only?.type === "string") {
			const entry = found[only.literal];
			if (entry === undefined) return [UNPLACED_PROGRAM];
			if (entry.computed !== true) {
				const file = segmentOf(entry.value);
				return PATH_PROGRAM.test(entry.value) ? [file, UNPLACED_PROGRAM] : [file];
			}
			// A template of node's path alone: `${process.execPath}`.
			if (
				entry.value === SUBSTITUTION &&
				isPunct(tokens[from + 1], "${") &&
				nodeValue(from + 2, tokens[to - 1]?.value === "`" ? to - 1 : to)
			) {
				return [NODE_PATH];
			}
			const tail = entry.value.slice(entry.value.lastIndexOf(SUBSTITUTION) + SUBSTITUTION.length);
			return PATH_PROGRAM.test(tail) ? [segmentOf(tail), UNPLACED_PROGRAM] : [UNPLACED_PROGRAM];
		}
		if (nodeValue(from, to)) return [NODE_PATH];
		// String(x), x.toString(), x + "" and [x][0]: the same value.
		const string = isName(tokens[from], "String") && spelled(tokens, "String");
		if (string && isPunct(tokens[from + 1], "(")) {
			const { args, close } = argumentsOf(tokens, from + 1);
			const [one] = args;
			if (close === to - 1 && args.length === 1 && one !== undefined) {
				return names(one[0], one[1], depth + 1);
			}
		}
		if (
			isName(tokens[to - 3], "toString") &&
			memberDot(tokens, to - 4) &&
			isPunct(tokens[to - 2], "(")
		) {
			if (isPunct(tokens[to - 1], ")")) return names(from, to - 4, depth + 1);
		}
		const plus = topLevel(tokens, from, to, (token) => isPunct(token, "+"));
		const empty = (at: number): boolean =>
			tokens[at]?.type === "string" && found[tokens[at]?.literal ?? -1]?.value === "";
		if (plus > from && plus === to - 2 && empty(to - 1)) return names(from, plus, depth + 1);
		if (plus === from + 1 && empty(from)) return names(from + 2, to, depth + 1);
		if (
			isPunct(tokens[from], "[") &&
			isPunct(tokens[to - 1], "]") &&
			isPunct(tokens[to - 3], "[")
		) {
			const close = argumentsOf(tokens, from).close;
			const [one] = argumentsOf(tokens, from).args;
			if (close === to - 4 && tokens[to - 2]?.value === "0" && one !== undefined) {
				return names(one[0], one[1], depth + 1);
			}
		}
		if (to === from + 1 && only?.type === "name") {
			if (!plainAt(only.value, from)) return [UNPLACED_PROGRAM];
			if (nodeNames.has(only.value)) return [NODE_PATH];
			const values = bound.get(only.value) ?? [];
			if (values.length === 0) return [UNPLACED_PROGRAM];
			return values.flatMap((at) => names(at, valueEnd(tokens, at), depth + 1));
		}
		// path.join(…, "node.exe"), path.resolve(…) and the like: the last argument's file.
		if (isPunct(tokens[to - 1], ")")) {
			const open = openerOf(tokens, to - 1);
			const callee = tokens[open - 1]?.value ?? "";
			const last = argumentsOf(tokens, open).args.at(-1);
			if ((callee === "join" || callee === "resolve") && last !== undefined) {
				return [...names(last[0], last[1], depth + 1), UNPLACED_PROGRAM];
			}
		}
		return [UNPLACED_PROGRAM];
	};
	const words = (start: number, end: number, depth = 0): readonly string[] | null => {
		if (depth > 8) return null;
		const only = end === start + 1 ? tokens[start] : undefined;
		if (only?.type === "name") {
			if (!plainAt(only.value, start) || changed(only.value, start)) return null;
			const values = bound.get(only.value);
			const [value] = values ?? [];
			return values?.length === 1 && value !== undefined
				? words(value, valueEnd(tokens, value), depth + 1)
				: null;
		}
		if (!isPunct(tokens[start], "[") || argumentsOf(tokens, start).close !== end - 1) return null;
		const all: string[] = [];
		for (const [from, to] of argumentsOf(tokens, start).args) {
			if (isPunct(tokens[from], ".") && isPunct(tokens[from + 2], ".")) {
				all.push(...(words(from + 3, to, depth + 1) ?? [UNPLACED_PROGRAM]));
				continue;
			}
			const word =
				to === from + 1 && tokens[from]?.type === "string" ? wordAt(tokens, found, from) : null;
			all.push(word ?? UNPLACED_PROGRAM);
		}
		return all;
	};
	return { names: (start, end) => names(start, end), words: (start, end) => words(start, end) };
}

// --- calls of the other exported runners ---

// A value of a caller's that a runner's row may bound at a program or code-carrying place, where
// the reader can't read it as a literal, each for its reason: identity, git given -c user.name= or
// -c user.email= before its command, each value a literal; forwarded, a parameter of the caller's
// own exported runner that its row reads at the same place, at each of its own calls; fetched, a
// Node binary from a runner whose row says it fetches one; argv, a value the module reads from its
// own command line; own-file, a node script given as a placed literal path to a file in the
// caller's own folder; container-path, a program in a container that a template names in a literal
// folder; file-text, a Dockerfile read from a literal path in the caller's own folder.
export type RunnerBound =
	| "identity"
	| "forwarded"
	| "fetched"
	| "argv"
	| "own-file"
	| "container-path"
	| "file-text";

// Where a runner's call gives the value at a place: its tokens; a parameter of the caller's own
// exported function, as its name, @ and its index, then the keys it is read through ("run@0.bin");
// none; or a value the reader can't read.
type Placed =
	| { readonly range: readonly [number, number] }
	| { readonly params: readonly string[] }
	| "absent"
	| "unread";

// Where a value at a runner's place comes from, as far as the reader follows it.
type Origin =
	| { readonly kind: "literal" | "template" | "param"; readonly value: string }
	| { readonly kind: "node" | "fetched" | "argv" | "unknown" };

// The child a runner's call starts, as the judge reads its program: git, Node (by its name, its own
// path or a bound value), docker, a program that runs code whatever its words (a shell, an
// interpreter, a wrapper or a batch file), or another.
type RunnerProgram = "git" | "node" | "docker" | "code" | "other";

// Each call of a runner the module imports (shapes, and spaces' members by their namespace), read
// for the child it starts: the program at the runner's place, the words its caller gives it, and a
// docker spec's command and Dockerfile. A call is reported where the program, or a value at a
// code-carrying place (git's, Node's or docker's word list among them), is one the reader can't
// read as a literal and the runner's row bounds none of its shapes; where its program is one the
// reader doesn't place (placedProgram), the runner's own among them, or runs code whatever its
// words; where git or docker is given a spread the reader can't read as a list; where git's words,
// read with the runner's own, may give it config or a command (gitCode); where Node's words give it
// code or a script the reader can't read; and where docker's or another program's words would be
// refused by the child rules (wordsCode, or codeFlag's eval, print or stdin flag).
// Any other mention of a runner (stored, passed on, called through call, apply or bind) is reported
// too, but for one that hands it to nothing (inert) and, of a runner that takes no value of its
// caller's (takesValue), the uses plainUse tells.
function runnerCalls(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	options: ModuleOptions,
): Unplaced[] {
	const own = options.own ?? new Map<string, RunnerRow>();
	const shapes = options.shapes ?? new Map<string, RunnerRow | null>();
	const spaces = new Map([...(options.spaces ?? [])].filter(([, space]) => holdsRunner(space)));
	const items: Unplaced[] = [];
	// The names a const binds to what a loaded module exports, each in its block, as an import clause's
	// name is bound in the whole file; false where the reader can't follow the name, or it names one of
	// two runners or exec.ts's.
	const bound: { readonly at: number; readonly value: RunnerExport; readonly block: Block }[] = [];
	const bind = (space: RunnerSpace, { local, imported, at, block }: LoadedName): boolean => {
		if (imported === null) return false;
		const value = imported === "*" ? { space } : space.get(imported);
		if (value === undefined) return true;
		if (local === null || value === null || typeof value === "string") return false;
		bound.push({ at, value, block });
		return true;
	};
	const loads = options.loads;
	for (const load of loads === undefined ? [] : loadedModules(tokens, found, names)) {
		const [space, ...others] = load.literals
			.map(({ kind, value }) => loads?.(kind, value) ?? new Map())
			.filter((space) => holdsRunner(space));
		if (space === undefined) continue;
		if (others.length === 0 && load.names?.every((name) => bind(space, name)) === true) continue;
		items.push({ call: load.kind, why: "unread", tokens: loadText(text, tokens, load) });
	}
	if (shapes.size === 0 && spaces.size === 0 && bound.length === 0) return items;
	let reader: ReturnType<typeof programReader> | undefined;
	const programs = (): ReturnType<typeof programReader> =>
		(reader ??= programReader(tokens, found));
	let registry: ReturnType<typeof registers> | undefined;
	const whole: Block = { start: 0, end: tokens.length };
	const spread = (at: number): boolean => isPunct(tokens[at], ".") && isPunct(tokens[at + 2], ".");
	// Whether tokens[at] is an object literal's or pattern's key (run: …), not a use of a name.
	const keyAt = (at: number): boolean =>
		isPunct(tokens[at + 1], ":") &&
		(isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",")) &&
		isPunct(tokens[openerBefore(tokens, at)], "{");
	const sites = new Map<string, readonly number[]>();
	const sitesOf = (name: string): readonly number[] => {
		const known = sites.get(name);
		if (known !== undefined) return known;
		const all = bindingSites(tokens, name);
		sites.set(name, all);
		return all;
	};
	// The binding of the name at tokens[at] that holds there in the narrowest block; -1 for none.
	const bindingAt = (at: number): number => {
		let best = -1;
		let start = -1;
		for (const site of sitesOf(tokens[at]?.value ?? "")) {
			const block = imported(tokens, site) ? whole : scopeOf(tokens, site);
			if (block.start <= at && at <= block.end && block.start >= start) {
				best = site;
				start = block.start;
			}
		}
		return best;
	};
	// tokens[start, end) past parentheses, casts, non-null assertions and an await.
	const bare = (start: number, end: number): [number, number] => {
		let [from, last] = valueWithin(tokens, start, end - 1);
		while (isName(tokens[from], "await") && last > from) {
			[from, last] = valueWithin(tokens, from + 1, last);
		}
		return [from, last + 1];
	};
	// The value of the const declaration whose name is tokens[site]; null for any other binding.
	const constValue = (site: number): [number, number] | null => {
		if (!isName(tokens[site - 1], "const") || isPunct(tokens[openerBefore(tokens, site)], "("))
			return null;
		const equals = typed(tokens, site + 1);
		if (!isPunct(tokens[equals], "=")) return null;
		return [equals + 1, valueEnd(tokens, equals + 1)];
	};
	// Whether the module writes a member of the name a const declaration at tokens[site] binds.
	const mutated = (site: number): boolean => {
		const name = tokens[site]?.value ?? "";
		return tokens.some(
			(token, k) =>
				isName(token, name) &&
				k !== site &&
				!memberDot(tokens, k - 1) &&
				!keyAt(k) &&
				bindingAt(k) === site &&
				((isPunct(tokens[k + 1], ".") && memberWritten(tokens, k + 2)) ||
					(isPunct(tokens[k + 1], "[") && memberWritten(tokens, argumentsOf(tokens, k + 1).close))),
		);
	};
	// The function whose parameter tokens[site] is: its ( and the parameter's index; null where the
	// name isn't a plain parameter of a function's own list.
	const parameter = (site: number): { readonly open: number; readonly index: number } | null => {
		const open = openerBefore(tokens, site);
		if (!isPunct(tokens[open], "(")) return null;
		const close = argumentsOf(tokens, open).close;
		const typedAfter = bodyAfter(tokens, close);
		const after = typedAfter >= 0 ? typedAfter : close + 1;
		const arrow = isPunct(tokens[after], "=") && isPunct(tokens[after + 1], ">");
		const head = statementHead(tokens, open) || isName(tokens[open - 1], "catch");
		if (!(arrow || (isPunct(tokens[after], "{") && !head))) return null;
		const index = argumentsOf(tokens, open).args.findIndex(([from]) => from === site);
		return index < 0 ? null : { open, index };
	};
	// The name a function whose parameters' ( is tokens[open] is declared by (function f, const f =),
	// and whether the module exports it; null for a function the reader names no way.
	const functionName = (
		open: number,
	): { readonly name: string; readonly exported: boolean } | null => {
		let k = open - 1;
		if (tokens[k]?.type === "name" && isName(tokens[k - 1], "function")) {
			const exported =
				isName(tokens[k - 2], "export") ||
				(isName(tokens[k - 2], "async") && isName(tokens[k - 3], "export"));
			return { name: tokens[k]?.value ?? "", exported };
		}
		if (isName(tokens[k], "async")) k--;
		if (!isPunct(tokens[k], "=") || tokens[k - 1]?.type !== "name") return null;
		const name = tokens[k - 1];
		if (!isName(tokens[k - 2], "const")) return null;
		return { name: name?.value ?? "", exported: isName(tokens[k - 3], "export") };
	};
	// The calls of a local function named `name`, each its ( : direct calls, and calls of a const
	// bound to a member, by brackets, of a const object that holds the function; null where the module
	// uses it any other way.
	const callsOf = (name: string, depth: number): number[] | null => {
		if (depth > 4) return null;
		const calls: number[] = [];
		for (const [k, token] of tokens.entries()) {
			if (!isName(token, name) || memberDot(tokens, k - 1) || sitesOf(name).includes(k)) continue;
			if (isName(tokens[k - 1], "typeof") || keyAt(k)) continue;
			if (isPunct(tokens[k + 1], "(")) {
				calls.push(k + 1);
				continue;
			}
			// A comparison: name === x, x !== name and the like.
			const compare =
				(isPunct(tokens[k + 2], "=") &&
					(isPunct(tokens[k + 1], "=") || isPunct(tokens[k + 1], "!"))) ||
				(isPunct(tokens[k - 1], "=") &&
					(isPunct(tokens[k - 2], "=") || isPunct(tokens[k - 2], "!")));
			if (compare) continue;
			// { name } or { key: name } in a const object, read by brackets into a const.
			const open = openerBefore(tokens, k);
			const member =
				isPunct(tokens[open], "{") &&
				(isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",") || isPunct(tokens[k - 1], ":"));
			const holder = member ? tokens[open - 2] : undefined;
			if (holder?.type !== "name" || !isPunct(tokens[open - 1], "=")) return null;
			if (!isName(tokens[open - 3], "const")) return null;
			for (const [r, use] of tokens.entries()) {
				if (!isName(use, holder.value) || r === open - 2 || memberDot(tokens, r - 1)) continue;
				if (isName(tokens[r - 1], "typeof") || keyAt(r)) continue;
				const alias = tokens[r - 2];
				if (!isPunct(tokens[r + 1], "[") || !isPunct(tokens[r - 1], "=") || alias?.type !== "name")
					return null;
				if (!isName(tokens[r - 3], "const")) return null;
				const more = callsOf(alias.value, depth + 1);
				if (more === null) return null;
				calls.push(...more);
			}
		}
		return calls;
	};
	// The exact text of a value the reader computes from literals alone: a string, a template, a +
	// and a join of a const array with a literal, each part one too, through the one const declaration
	// of a name; null for any other.
	const folded = (start: number, end: number, depth = 0): string | null => {
		if (depth > 8) return null;
		const [from, to] = bare(start, end);
		const token = tokens[from];
		if (token?.type === "string" && step(tokens, from) === to) {
			const entry = found[token.literal];
			if (entry === undefined) return null;
			if (entry.computed !== true) return entry.value;
			const parts = entry.value.split(SUBSTITUTION);
			const values: string[] = [];
			let k = from + 1;
			while (k < to && isPunct(tokens[k], "${")) {
				let end = k + 1;
				while (end < to - 1 && !isPunct(tokens[end], "${")) end = step(tokens, end);
				const value = folded(k + 1, end, depth + 1);
				if (value === null) return null;
				values.push(value);
				k = end;
			}
			if (values.length !== parts.length - 1) return null;
			return parts.map((part, i) => part + (values[i] ?? "")).join("");
		}
		const plus = topLevel(tokens, from, to, (item, at) => at > from && isPunct(item, "+"));
		if (plus > from) {
			const left = folded(from, plus, depth + 1);
			const right = left === null ? null : folded(plus + 1, to, depth + 1);
			return left === null || right === null ? null : left + right;
		}
		// A list's join with a literal: [ … ].join("; "), or a const list's.
		const open = isPunct(tokens[to - 1], ")") ? openerOf(tokens, to - 1) : -1;
		if (open > from && isName(tokens[open - 1], "join") && memberDot(tokens, open - 2)) {
			const { args } = argumentsOf(tokens, open);
			const [only] = args;
			const separator =
				args.length === 1 && only !== undefined ? folded(only[0], only[1], depth + 1) : null;
			const list = separator === null ? null : wordsOf(from, open - 2, depth + 1);
			if (separator === null || list === null || list.some((word) => word === null)) return null;
			return list.join(separator);
		}
		if (to === from + 1 && token?.type === "name") {
			const site = bindingAt(from);
			const value = site < 0 ? null : constValue(site);
			return value === null ? null : folded(value[0], value[1], depth + 1);
		}
		return null;
	};
	// The words of a list, tokens[start, end), each its exact text or null where the reader can't fold
	// it: an array literal, through spreads of lists, or the one const declaration of a name the module
	// leaves unchanged; null where the value is no list the reader reads.
	const wordsOf = (start: number, end: number, depth = 0): (string | null)[] | null => {
		if (depth > 8) return null;
		const [from, to] = bare(start, end);
		if (isPunct(tokens[from], "[") && argumentsOf(tokens, from).close === to - 1) {
			const words: (string | null)[] = [];
			for (const [s, e] of argumentsOf(tokens, from).args) {
				if (spread(s)) {
					const inner = wordsOf(s + 3, e, depth + 1);
					if (inner === null) return null;
					words.push(...inner);
				} else words.push(folded(s, e, depth + 1));
			}
			return words;
		}
		if (to === from + 1 && tokens[from]?.type === "name") {
			const site = bindingAt(from);
			const value = site < 0 ? null : constValue(site);
			if (value === null) return null;
			const into = written(site);
			if (into.unknown || into.values.length > 0 || into.lists.length > 0) return null;
			return wordsOf(value[0], value[1], depth + 1);
		}
		return null;
	};
	// The value at a place of a runner's call whose arguments are `args`.
	const placed = (args: readonly (readonly [number, number])[], place: string): Placed => {
		const [head = "", ...path] = place.slice(1).split(".");
		const index = Number(head.replace(/\+$/, ""));
		if (args.slice(0, index + 1).some(([from]) => spread(from))) return "unread";
		const arg = args[index];
		return arg === undefined ? "absent" : through(arg[0], arg[1], path, 0);
	};
	// The key and value a const declaration's object pattern binds the name at tokens[site] from
	// (const { a, b: c } = value); null for any other binding, or one with a default or a rest.
	const patternKey = (
		site: number,
	): { readonly key: string; readonly value: [number, number] } | null => {
		const open = openerBefore(tokens, site);
		if (!isPunct(tokens[open], "{") || !isName(tokens[open - 1], "const")) return null;
		const { args, close } = argumentsOf(tokens, open);
		if (!isPunct(tokens[close + 1], "=") || isPunct(tokens[close + 2], "=")) return null;
		const entry = args.find(([from, to]) => from <= site && site < to);
		if (entry === undefined || entry[1] !== site + 1) return null;
		const key = entry[0] === site ? tokens[site]?.value : wordAt(tokens, found, entry[0]);
		const renamed = entry[0] + 2 === site && isPunct(tokens[entry[0] + 1], ":");
		if (key === undefined || key === null || !(entry[0] === site || renamed)) return null;
		return { key, value: [close + 2, valueEnd(tokens, close + 2)] };
	};
	// The ( of the parameters of the module's own function a name at tokens[at] calls: a function
	// declaration's, or a const arrow's or function expression's; -1 for any other.
	const localFunction = (at: number): number => {
		const site = bindingAt(at);
		if (site < 0 || imported(tokens, site)) return -1;
		if (isName(tokens[site - 1], "function") && isPunct(tokens[site + 1], "(")) return site + 1;
		const value = constValue(site);
		if (value === null) return -1;
		let params = bare(value[0], value[1])[0];
		if (isName(tokens[params], "async")) params++;
		return isPunct(tokens[params], "(") && functionAt(tokens, params, value[1]) ? params : -1;
	};
	// The value read through `path` from tokens[start, end): an object literal's last own key or a
	// spread's, an array literal's element, through a const name, a call of a local const arrow with
	// no parameters, or a parameter of the caller's exported function.
	const through = (start: number, end: number, path: readonly string[], depth: number): Placed => {
		if (depth > 8) return "unread";
		if (path.length === 0) return { range: [start, end] };
		const [from, to] = bare(start, end);
		const [key = "", ...rest] = path;
		if (isPunct(tokens[from], "{") && argumentsOf(tokens, from).close === to - 1) {
			const members = argumentsOf(tokens, from).args;
			for (let m = members.length - 1; m >= 0; m--) {
				const [s, e] = members[m] ?? [0, 0];
				if (spread(s)) {
					const inner = through(s + 3, e, path, depth + 1);
					if (inner !== "absent") return inner;
					continue;
				}
				const name = tokens[s]?.type === "punct" ? null : wordAt(tokens, found, s);
				const shorthand = e === s + 1 && tokens[s]?.type === "name";
				if (name === null || (!shorthand && !isPunct(tokens[s + 1], ":"))) return "unread";
				if (name !== key) continue;
				return shorthand ? through(s, s + 1, rest, depth + 1) : through(s + 2, e, rest, depth + 1);
			}
			return "absent";
		}
		if (
			isPunct(tokens[from], "[") &&
			argumentsOf(tokens, from).close === to - 1 &&
			/^\d+$/.test(key)
		) {
			const elements = argumentsOf(tokens, from).args;
			const n = Number(key);
			if (elements.slice(0, n + 1).some(([s]) => spread(s))) return "unread";
			const element = elements[n];
			return element === undefined ? "absent" : through(element[0], element[1], rest, depth + 1);
		}
		const call = isPunct(tokens[to - 1], ")") ? openerOf(tokens, to - 1) : -1;
		const maker = call > from ? calledShape(from, call - 1) : undefined;
		if (maker !== undefined && "returns" in maker) {
			const place = maker.returns[key];
			const value = place === undefined ? "unread" : placed(argumentsOf(tokens, call).args, place);
			if (typeof value !== "object") return value;
			if ("params" in value)
				return { params: value.params.map((param) => [param, ...rest].join(".")) };
			return through(value.range[0], value.range[1], rest, depth + 1);
		}
		if (call === from + 1 && tokens[from]?.type === "name") {
			const params = localFunction(from);
			const returns = params < 0 ? [] : (returned(tokens, params) ?? []);
			const [only] = returns;
			return returns.length === 1 && only !== undefined
				? through(only[0], only[1], path, depth + 1)
				: "unread";
		}
		if (to === from + 1 && tokens[from]?.type === "name") {
			const site = bindingAt(from);
			if (site < 0) return "unread";
			const value = constValue(site);
			if (value !== null)
				return mutated(site) ? "unread" : through(value[0], value[1], path, depth + 1);
			const pattern = patternKey(site);
			if (pattern !== null)
				return through(pattern.value[0], pattern.value[1], [pattern.key, ...path], depth + 1);
			const param = parameter(site);
			const fn = param === null ? null : functionName(param.open);
			if (param === null || fn === null) return "unread";
			if (fn.exported) return { params: [`${fn.name}@${param.index}.${path.join(".")}`] };
			// A local function's parameter: the value each of its calls gives, where they agree.
			const calls = callsOf(fn.name, 0);
			const found = (calls ?? []).map((open): Placed => {
				const { args } = argumentsOf(tokens, open);
				if (args.slice(0, param.index + 1).some(([s]) => spread(s))) return "unread";
				const arg = args[param.index];
				return arg === undefined ? "absent" : through(arg[0], arg[1], path, depth + 1);
			});
			const [one] = found;
			if (calls === null || one === undefined) return "unread";
			if (found.length === 1) return one;
			const params = found.flatMap((item) =>
				typeof item === "object" && "params" in item ? item.params : [],
			);
			const all = found.every((item) => typeof item === "object" && "params" in item);
			return all ? { params } : "unread";
		}
		return "unread";
	};
	// Where the value tokens[start, end) comes from.
	const origins = (start: number, end: number, depth = 0): Origin[] => {
		const unknown: Origin[] = [{ kind: "unknown" }];
		if (depth > 12) return unknown;
		const [from, to] = bare(start, end);
		if (from >= to) return unknown;
		const literal = folded(from, to);
		if (literal !== null) return [{ kind: "literal", value: literal }];
		const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
		if (question >= from) {
			const colon = colonOf(tokens, question, to);
			if (colon < 0) return unknown;
			return [...origins(question + 1, colon, depth + 1), ...origins(colon + 1, to, depth + 1)];
		}
		const fallback = topLevel(
			tokens,
			from,
			to,
			(token, at) =>
				at > from &&
				((isPunct(token, "?") && isPunct(tokens[at + 1], "?")) ||
					(isPunct(token, "|") && isPunct(tokens[at + 1], "|"))),
		);
		if (fallback > from) {
			return [...origins(from, fallback, depth + 1), ...origins(fallback + 2, to, depth + 1)];
		}
		const programNames = programs().names(from, to);
		if (programNames.every((name) => name === NODE_PATH)) return [{ kind: "node" }];
		const token = tokens[from];
		if (token?.type === "string" && step(tokens, from) === to) {
			return [{ kind: "template", value: found[token.literal]?.value ?? "" }];
		}
		if (
			isName(token, "process") &&
			isPunct(tokens[from + 1], ".") &&
			isName(tokens[from + 2], "argv")
		) {
			return bindingAt(from) < 0 ? [{ kind: "argv" }] : unknown;
		}
		if (to === from + 1 && token?.type === "name") return named(from, depth);
		const last = tokens[to - 1];
		// A member: x.k, x?.k, x["k"]; an element: x[i], x.at(i), x.get(k).
		if (last?.type === "name" && memberDot(tokens, to - 2)) {
			const owner = isPunct(tokens[to - 3], "?") ? to - 3 : to - 2;
			return member(from, owner, last.value, depth);
		}
		if (isPunct(last, "]")) {
			const open = openerBefore(tokens, to - 1);
			if (open > from && isPunct(tokens[open], "[")) {
				const owner =
					memberDot(tokens, open - 1) && isPunct(tokens[open - 2], "?") ? open - 2 : open;
				const key =
					open + 2 === to - 1 && tokens[open + 1]?.type === "string"
						? wordAt(tokens, found, open + 1)
						: null;
				return key === null ? contents(from, owner, depth) : member(from, owner, key, depth);
			}
		}
		if (isPunct(last, ")")) {
			const open = openerOf(tokens, to - 1);
			const callee = tokens[open - 1];
			const dotted = memberDot(tokens, open - 2);
			if (dotted && (isName(callee, "at") || isName(callee, "get"))) {
				const owner = isPunct(tokens[open - 3], "?") ? open - 3 : open - 2;
				return contents(from, owner, depth);
			}
			if (
				dotted &&
				isName(callee, "parse") &&
				isName(tokens[open - 3], "JSON") &&
				open - 3 === from
			) {
				const [arg] = argumentsOf(tokens, open).args;
				return arg === undefined ? unknown : origins(arg[0], arg[1], depth + 1);
			}
			const runner = calledShape(from, open - 1);
			if (runner !== undefined) {
				return "program" in runner && runner.fetches === true ? [{ kind: "fetched" }] : unknown;
			}
			if (open === from + 1 && callee?.type === "name") {
				const params = localFunction(from);
				if (params < 0) return unknown;
				return (returned(tokens, params) ?? [[0, 0]]).flatMap(([s, e]) =>
					e > s ? origins(s, e, depth + 1) : unknown,
				);
			}
		}
		return unknown;
	};
	// Where a name's value at tokens[at] comes from, by its binding there.
	const named = (at: number, depth: number): Origin[] => {
		const unknown: Origin[] = [{ kind: "unknown" }];
		const site = bindingAt(at);
		if (site < 0 || imported(tokens, site)) return unknown;
		const value = constValue(site);
		if (value !== null) return origins(value[0], value[1], depth + 1);
		const pattern = patternKey(site);
		if (pattern !== null) return member(pattern.value[0], pattern.value[1], pattern.key, depth + 1);
		const keyword = tokens[site - 1];
		const declared = ["const", "let", "var"].some((word) => isName(keyword, word));
		if (declared && isName(tokens[site + 1], "of")) {
			const end = argumentsOf(tokens, openerBefore(tokens, site)).close;
			return contents(site + 2, end, depth + 1);
		}
		const param = parameter(site);
		if (param !== null) {
			const fn = functionName(param.open);
			if (fn === null) return unknown;
			if (fn.exported) return [{ kind: "param", value: `${fn.name}@${param.index}` }];
			const calls = callsOf(fn.name, 0);
			if (calls === null) return unknown;
			return calls.flatMap((open) => {
				const { args } = argumentsOf(tokens, open);
				if (args.slice(0, param.index + 1).some(([s]) => spread(s))) return unknown;
				const arg = args[param.index];
				return arg === undefined ? [] : origins(arg[0], arg[1], depth + 1);
			});
		}
		// const [a, b = "x"] = value: an element of the value, or the default.
		const open = openerBefore(tokens, site);
		if (isPunct(tokens[open], "[") && isName(tokens[open - 1], "const")) {
			const close = argumentsOf(tokens, open).close;
			if (!isPunct(tokens[close + 1], "=")) return unknown;
			const element = argumentsOf(tokens, open).args.find(([s]) => s === site);
			const fallback =
				element !== undefined && isPunct(tokens[site + 1], "=")
					? origins(site + 2, element[1], depth + 1)
					: [];
			return [...contents(close + 2, valueEnd(tokens, close + 2), depth + 1), ...fallback];
		}
		return unknown;
	};
	// Where a member `key` of the value tokens[from, owner) comes from: the member of the object it
	// reads to, of each element of the list it takes one of, or of a parameter's or the command line's
	// value.
	const member = (from: number, owner: number, key: string, depth: number): Origin[] => {
		if (depth > 12) return [{ kind: "unknown" }];
		const value = through(from, owner, [key], depth);
		if (typeof value === "object" && "range" in value)
			return origins(value.range[0], value.range[1], depth + 1);
		if (typeof value === "object")
			return value.params.map((param): Origin => ({ kind: "param", value: param }));
		if (value === "absent") return [];
		const list = listOf(from, owner);
		const items = list === null ? null : elements(list[0], list[1], depth + 1);
		if (items !== null) return items.flatMap(([s, e]) => member(s, e, key, depth + 1));
		return origins(from, owner, depth + 1).flatMap((origin): Origin[] => {
			if (origin.kind === "argv") return [origin];
			if (origin.kind === "param") return [{ kind: "param", value: `${origin.value}.${key}` }];
			if (origin.kind === "literal" && /^(?:\{\}|\[\])$/.test(origin.value)) return [];
			return [{ kind: "unknown" }];
		});
	};
	// The list tokens[from, end) takes an element of (list[i], list?.[i], list.at(i), list.get(k));
	// null for any other value.
	const listOf = (from: number, end: number): [number, number] | null => {
		const [s, e] = bare(from, end);
		if (isPunct(tokens[e - 1], "]")) {
			const open = matchingOpener(tokens, e - 1);
			if (open <= s || !isPunct(tokens[open], "[")) return null;
			return memberDot(tokens, open - 1) && isPunct(tokens[open - 2], "?")
				? [s, open - 2]
				: [s, open];
		}
		if (isPunct(tokens[e - 1], ")")) {
			const open = openerOf(tokens, e - 1);
			const callee = tokens[open - 1];
			if (!(isName(callee, "at") || isName(callee, "get")) || !memberDot(tokens, open - 2))
				return null;
			const owner = isPunct(tokens[open - 3], "?") ? open - 3 : open - 2;
			return owner > s ? [s, owner] : null;
		}
		return null;
	};
	// The values a list, tokens[from, end), holds, each its tokens: an array literal's elements,
	// through spreads, a map's callback's returns, and the one const declaration of a name with what
	// the module writes into it; null where the reader can't read them all.
	const elements = (
		from: number,
		end: number,
		depth: number,
	): (readonly [number, number])[] | null => {
		if (depth > 12) return null;
		const [s, e] = bare(from, end);
		if (isPunct(tokens[s], "[") && argumentsOf(tokens, s).close === e - 1) {
			const items: (readonly [number, number])[] = [];
			for (const [a, b] of argumentsOf(tokens, s).args) {
				const inner = spread(a) ? elements(a + 3, b, depth + 1) : [[a, b] as const];
				if (inner === null) return null;
				items.push(...inner);
			}
			return items;
		}
		if (isPunct(tokens[e - 1], ")")) {
			const open = openerOf(tokens, e - 1);
			if (!isName(tokens[open - 1], "map") || !memberDot(tokens, open - 2)) return null;
			const [callback] = argumentsOf(tokens, open).args;
			const fn = callback === undefined ? -1 : callback[0];
			if (
				callback === undefined ||
				!isPunct(tokens[fn], "(") ||
				!functionAt(tokens, fn, callback[1])
			) {
				return null;
			}
			const returns = returned(tokens, fn);
			return returns === null || returns.some(([a, b]) => b <= a) ? null : [...returns];
		}
		if (e === s + 1 && tokens[s]?.type === "name") {
			const site = bindingAt(s);
			const value = site < 0 ? null : constValue(site);
			if (value === null) return null;
			const into = written(site);
			if (into.unknown || into.lists.length > 0) return null;
			const own = emptyAt(value[0], value[1]) ? [] : elements(value[0], value[1], depth + 1);
			return own === null ? null : [...own, ...into.values];
		}
		return null;
	};
	// Whether tokens[start, end) is an empty object, list or map.
	const emptyAt = (start: number, end: number): boolean => {
		const [vs, ve] = bare(start, end);
		return (
			(isPunct(tokens[vs], "{") && ve === vs + 2) ||
			(isPunct(tokens[vs], "[") && ve === vs + 2) ||
			(isName(tokens[vs], "new") && isName(tokens[vs + 1], "Map") && ve === vs + 4)
		);
	};
	// Where the elements of the value tokens[from, owner) come from: an array literal's, a const
	// list's with what the module writes into it (x[k] = v, x.k = v, push, unshift, set), a map's
	// callback's returns, and a value from the command line or a parameter.
	const contents = (from: number, owner: number, depth: number): Origin[] => {
		const unknown: Origin[] = [{ kind: "unknown" }];
		if (depth > 12) return unknown;
		const [s, e] = bare(from, owner);
		if (isPunct(tokens[s], "[") && argumentsOf(tokens, s).close === e - 1) {
			return argumentsOf(tokens, s).args.flatMap(([a, b]) =>
				spread(a) ? contents(a + 3, b, depth + 1) : origins(a, b, depth + 1),
			);
		}
		if (isPunct(tokens[e - 1], ")")) {
			const open = openerOf(tokens, e - 1);
			const callee = tokens[open - 1];
			if (isName(callee, "map") && memberDot(tokens, open - 2)) {
				const [callback] = argumentsOf(tokens, open).args;
				const fn = callback === undefined ? -1 : callback[0];
				if (
					callback === undefined ||
					!isPunct(tokens[fn], "(") ||
					!functionAt(tokens, fn, callback[1])
				)
					return unknown;
				return (returned(tokens, fn) ?? [[0, 0]]).flatMap(([a, b]) =>
					b > a ? origins(a, b, depth + 1) : unknown,
				);
			}
			if (isName(callee, "slice") && memberDot(tokens, open - 2)) {
				return origins(s, open - 2, depth + 1).flatMap((origin): Origin[] =>
					origin.kind === "argv" ? [origin] : [{ kind: "unknown" }],
				);
			}
		}
		if (e === s + 1 && tokens[s]?.type === "name") {
			const site = bindingAt(s);
			const value = site < 0 ? null : constValue(site);
			if (value !== null) {
				const into = written(site);
				const own = emptyAt(value[0], value[1]) ? [] : contents(value[0], value[1], depth + 1);
				return [
					...own,
					...into.values.flatMap(([a, b]) => origins(a, b, depth + 1)),
					...into.lists.flatMap(([a, b]) => contents(a, b, depth + 1)),
					...(into.unknown ? unknown : []),
				];
			}
		}
		return origins(s, e, depth + 1).flatMap((origin): Origin[] => {
			if (origin.kind === "argv") return [origin];
			if (origin.kind === "param") return [{ kind: "param", value: `${origin.value}[]` }];
			if (origin.kind === "literal" && /^(?:\{\}|\[\])$/.test(origin.value)) return [];
			return [{ kind: "unknown" }];
		});
	};
	// What the module writes into the list, map or object a const declaration at tokens[site] binds:
	// each value it assigns to a member or element (x[k] = v, x.k = v, x[k] ??= v) or adds (push,
	// unshift, set), and each list it spreads into a push; unknown where it writes one any other way
	// or hands the value to a call, an assignment or another value.
	const written = (
		site: number,
	): {
		readonly values: (readonly [number, number])[];
		readonly lists: (readonly [number, number])[];
		readonly unknown: boolean;
	} => {
		const name = tokens[site]?.value ?? "";
		const values: (readonly [number, number])[] = [];
		const lists: (readonly [number, number])[] = [];
		let unknown = false;
		for (const [k, token] of tokens.entries()) {
			if (k === site || !isName(token, name) || memberDot(tokens, k - 1) || keyAt(k)) continue;
			if (bindingAt(k) !== site) continue;
			const method = tokens[k + 2];
			const call =
				isPunct(tokens[k + 1], ".") && method?.type === "name" && isPunct(tokens[k + 3], "(");
			if (call && (method.value === "push" || method.value === "unshift")) {
				for (const [a, b] of argumentsOf(tokens, k + 3).args) {
					if (spread(a)) lists.push([a + 3, b]);
					else values.push([a, b]);
				}
				continue;
			}
			if (call && method.value === "set") {
				const value = argumentsOf(tokens, k + 3).args[1];
				if (value !== undefined) values.push(value);
				continue;
			}
			if (call) {
				if (!LIST_READS.has(method.value)) unknown = true;
				continue;
			}
			const last = isPunct(tokens[k + 1], "[")
				? argumentsOf(tokens, k + 1).close
				: isPunct(tokens[k + 1], ".") && method?.type === "name"
					? k + 2
					: -1;
			const write = last < 0 ? null : writeOf(tokens, last);
			if (write !== null) {
				let at = write.end + 1;
				let operator = "";
				while (at <= write.end + 3 && /^[-+*/%&|^<>?]$/.test(tokens[at]?.value ?? "")) {
					operator += tokens[at]?.value ?? "";
					at++;
				}
				const plain = write.kind === "assigned" && ["", "??", "||", "&&"].includes(operator);
				if (!plain) unknown = true;
				else values.push([at + 1, valueEnd(tokens, at + 1)]);
				continue;
			}
			if (last >= 0 || isPunct(tokens[k + 1], ".")) continue;
			const handed =
				isPunct(tokens[k - 1], "(") ||
				isPunct(tokens[k - 1], ",") ||
				isPunct(tokens[k - 1], "=") ||
				isPunct(tokens[k - 1], ":") ||
				isPunct(tokens[k - 1], "[") ||
				isPunct(tokens[k - 1], "{") ||
				isName(tokens[k - 1], "return");
			if (handed && !held(k, 0)) unknown = true;
		}
		return { values, lists, unknown };
	};
	// Whether a value at tokens[at] is only read where the module hands it on: as JSON.stringify's
	// one argument, or as a member of an object or list literal a const declaration binds that the
	// module only reads so too.
	const held = (at: number, depth: number): boolean => {
		if (depth > 4) return false;
		const open = openerBefore(tokens, at);
		const { args, close } = argumentsOf(tokens, open);
		// JSON.stringify's one argument, tokens[from, to).
		const stringified = (from: number, to: number): boolean => {
			const call = openerBefore(tokens, from);
			const [only, ...more] = argumentsOf(tokens, call).args;
			return (
				isPunct(tokens[call], "(") &&
				more.length === 0 &&
				only?.[0] === from &&
				only?.[1] === to &&
				isName(tokens[call - 1], "stringify") &&
				memberDot(tokens, call - 2) &&
				isName(tokens[call - 3], "JSON") &&
				!memberDot(tokens, call - 4)
			);
		};
		// A tabled runner's call, whose ( is tokens[call].
		const runnerCall = (call: number): boolean => {
			const last = call - 1;
			const row = calledShape(memberDot(tokens, last - 1) ? last - 2 : last, last);
			return row !== undefined && "program" in row;
		};
		if (isPunct(tokens[open], "(")) return stringified(at, at + 1) || runnerCall(open);
		const literal = isPunct(tokens[open], "{") || isPunct(tokens[open], "[");
		const member = args.some(
			([from, to]) => to === at + 1 && (from === at || isPunct(tokens[at - 1], ":")),
		);
		if (!literal || !member) return false;
		if (stringified(open, close + 1)) return true;
		const call = openerBefore(tokens, open);
		const argument = argumentsOf(tokens, call).args.some(
			([from, to]) => from === open && to === close + 1,
		);
		if (isPunct(tokens[call], "(") && argument && runnerCall(call)) return true;
		const site = open - 2;
		if (!isPunct(tokens[open - 1], "=") || !isName(tokens[open - 3], "const")) return false;
		if (valueEnd(tokens, open) !== close + 1) return false;
		const name = tokens[site]?.value ?? "";
		return tokens.every((token, k) => {
			if (k === site || !isName(token, name) || memberDot(tokens, k - 1) || keyAt(k)) return true;
			if (bindingAt(k) !== site) return true;
			return held(k, depth + 1);
		});
	};
	// What a namespace exports as `name`.
	const memberOf = (value: RunnerExport | undefined, name: string): RunnerExport | undefined =>
		isSpace(value) ? value.space.get(name) : undefined;
	// What an imported name and the members after it, tokens[start, last], name: a runner, a namespace
	// of them, or nothing.
	const exportAt = (start: number, last: number): RunnerExport | undefined => {
		if (tokens[start]?.type !== "name") return undefined;
		const name = tokens[start]?.value ?? "";
		const space = spaces.get(name);
		const [near] = bound
			.filter(({ at, block }) => {
				const inside = block.start < start && start < block.end;
				return inside && tokens[at]?.value === name;
			})
			.sort((a, b) => b.block.start - a.block.start);
		let value = near?.value ?? (space === undefined ? shapes.get(name) : { space });
		for (let k = start + 1; k < last; k += 2) {
			if (!isPunct(tokens[k], ".")) return undefined;
			value = memberOf(value, tokens[k + 1]?.value ?? "");
		}
		return value;
	};
	// The row of the runner a call's callee, tokens[start, open), names: an imported runner or a
	// namespace's member, by its whole path.
	const calledShape = (start: number, last: number): RunnerRow | undefined => {
		const value = exportAt(start, last);
		if (typeof value !== "object" || value === null || isSpace(value)) return undefined;
		const site = bindingAt(start);
		const own = site >= 0 && !imported(tokens, site) && !bound.some(({ at }) => at === site);
		return own ? undefined : value;
	};
	// Whether each origin of a value at a program or code-carrying place is one the reader reads (a
	// literal it folds, or Node's own path) or one the runner's row bounds; `place` is the place in
	// the calling runner's own row a forwarded parameter must stand at.
	const allowed = (
		values: readonly Origin[],
		bounds: readonly RunnerBound[],
		caller: string,
	): boolean =>
		values.length > 0 &&
		values.every((origin) => {
			if (origin.kind === "literal" || origin.kind === "node") return true;
			if (origin.kind === "fetched") return bounds.includes("fetched");
			if (origin.kind === "argv") return bounds.includes("argv");
			if (origin.kind === "param")
				return bounds.includes("forwarded") && forwarded(origin.value, caller);
			if (origin.kind === "template") {
				return (
					bounds.includes("container-path") &&
					/^\/(?:[^/$]+\/)*[^/$]*\$\{\}[^/]*$/.test(origin.value)
				);
			}
			return false;
		});
	// Whether a parameter ("f@0.nodeBin") is the one the module's own runner f takes at the place
	// `kind` ("program", "words" or "cmd") of its row.
	const forwarded = (param: string, kind: string): boolean => {
		const at = param.indexOf("@");
		const row = own.get(param.slice(0, at)) as Record<string, unknown> | undefined;
		const place = row?.[kind];
		return typeof place === "string" && `${param.slice(0, at)}${place}` === param;
	};
	// How the program at a runner's call reads.
	const programOf = (
		shape: RunnerShape,
		args: readonly (readonly [number, number])[],
	): RunnerProgram | null => {
		const bounds = shape.bounds ?? [];
		// What a program named here makes the child; null for one the reader doesn't place.
		const kind = (program: string): RunnerProgram | null =>
			placedProgram(program) ? kindOf(program) : null;
		if (!shape.program.startsWith("@")) return kind(shape.program);
		const value = placed(args, shape.program);
		if (value === "absent") return shape.fallback === undefined ? null : kind(shape.fallback);
		if (value === "unread") return null;
		if ("params" in value) {
			const each = value.params.every((param) => forwarded(param, "program"));
			return bounds.includes("forwarded") && each ? "node" : null;
		}
		const values = origins(value.range[0], value.range[1]);
		if (!allowed(values, bounds, "program")) return null;
		const kinds = values.map((origin) =>
			origin.kind === "literal" ? kind(origin.value) : ("node" as const),
		);
		if (kinds.includes(null)) return null;
		if (kinds.includes("code")) return "code";
		return kinds.every((kind) => kind === kinds[0]) ? (kinds[0] ?? null) : "code";
	};
	// The words a runner's call gives its child, the runner's own first: each its text where the
	// reader folds it, null where it can't, with its tokens; a spread the reader can't read as a list
	// is one entry of its own (spread). Null where the call gives a list the reader can't read at all.
	const callerWords = (
		shape: RunnerShape,
		args: readonly (readonly [number, number])[],
	): Word[] | null => {
		const words: Word[] = (shape.first ?? []).map((word): Word => {
			if (!word.startsWith("@")) return { word, range: null, spread: false };
			const value = placed(args, word);
			if (typeof value === "object" && "range" in value) {
				return { word: folded(value.range[0], value.range[1]), range: value.range, spread: false };
			}
			return { word: value === "absent" ? "" : null, range: null, spread: false };
		});
		if (shape.words === undefined) return words;
		const entries = (list: readonly (readonly [number, number])[]): Word[] =>
			list.flatMap(([s, e]): Word[] => {
				if (!spread(s)) return [{ word: folded(s, e), range: [s, e], spread: false }];
				const inner = wordsOf(s + 3, e);
				return inner === null
					? [{ word: null, range: [s, e], spread: true }]
					: inner.map((word) => ({ word, range: null, spread: false }));
			});
		if (shape.words.endsWith("+")) {
			return [...words, ...entries(args.slice(Number(shape.words.slice(1, -1))))];
		}
		const value = placed(args, shape.words);
		if (value === "absent") return words;
		if (value === "unread" || "params" in value) return null;
		const [from, to] = bare(value.range[0], value.range[1]);
		const drop = shape.drop ?? 0;
		if (isPunct(tokens[from], "[") && argumentsOf(tokens, from).close === to - 1) {
			const list = argumentsOf(tokens, from).args;
			if (list.slice(0, drop).some(([s]) => spread(s))) return null;
			return [...words, ...entries(list.slice(drop))];
		}
		const list = wordsOf(from, to);
		if (list === null) return null;
		return [...words, ...list.slice(drop).map((word) => ({ word, range: null, spread: false }))];
	};
	// Whether a node script word, tokens[range], is a placed literal path to a file in the caller's
	// own folder: a placed URL or path (placedScript), or the call, with one literal file name, of a
	// local const arrow that places its parameter in a literal folder below the module's own.
	const ownFile = (range: readonly [number, number] | null): boolean => {
		if (range === null) return false;
		const [from, to] = bare(range[0], range[1]);
		if (placedScript(tokens, [from, to])) return true;
		let value: readonly [number, number] = [from, to];
		if (to === from + 1 && tokens[from]?.type === "name") {
			const site = bindingAt(from);
			const bound = site < 0 ? null : constValue(site);
			if (bound === null) return false;
			value = bare(bound[0], bound[1]);
		}
		const open = value[0] + 1;
		const callee = tokens[value[0]];
		if (callee?.type !== "name" || !isPunct(tokens[open], "(")) return false;
		if (argumentsOf(tokens, open).close !== value[1] - 1) return false;
		const { args } = argumentsOf(tokens, open);
		const [only] = args;
		const file = args.length === 1 && only !== undefined ? folded(only[0], only[1]) : null;
		if (file === null || !/^[\w.-]+$/.test(file) || /^\.\.?$/.test(file)) return false;
		const site = bindingAt(value[0]);
		const helper = site < 0 ? null : constValue(site);
		if (helper === null) return false;
		const params = bare(helper[0], helper[1])[0];
		if (!isPunct(tokens[params], "(") || !functionAt(tokens, params, helper[1])) return false;
		const named = argumentsOf(tokens, params).args;
		const parameterName = named.length === 1 ? tokens[named[0]?.[0] ?? -1] : undefined;
		const [body] = returned(tokens, params) ?? [];
		if (parameterName?.type !== "name" || body === undefined) return false;
		// fileURLToPath(new URL(`./folder/${name}`, import.meta.url)), with the one substitution the
		// parameter and the template's text a relative path that stays below the module's folder.
		const written = rendered(text, tokens, body[0], body[1]).replace(/\s+/g, " ");
		const shape = new RegExp(
			`^fileURLToPath \\( new URL \\( \`\\./((?:[\\w.-]+/)*)\\$\\{${parameterName.value}\\}\` , import \\. meta \\. url \\) \\)$`,
		);
		const match = shape.exec(written);
		const own = spelled(tokens, "URL") && spelled(tokens, "fileURLToPath");
		return own && match !== null && !/(?:^|\/)\.\.?\//.test(match[1] ?? "");
	};
	// Whether a Dockerfile value, tokens[range], is the text of a file read from a literal path below
	// the caller's own folder: readFileSync(path.join(<folder>, "<file>"), "utf8"), in place or
	// through the one const declaration of a name, where the folder is ownFolder's.
	const fileText = (range: readonly [number, number]): boolean => {
		let [from, to] = bare(range[0], range[1]);
		if (to === from + 1 && tokens[from]?.type === "name") {
			const site = bindingAt(from);
			const bound = site < 0 ? null : constValue(site);
			if (bound === null) return false;
			[from, to] = bare(bound[0], bound[1]);
		}
		const written = rendered(text, tokens, from, to);
		const read =
			/^(?:fs \. )?readFileSync \( path \. join \( (\w+) , "([\w.-]+)" \) , "utf8" \)$/.exec(
				written,
			);
		if (read === null) return false;
		const use = tokens.findIndex((token, k) => k >= from && isName(token, read[1] ?? ""));
		return use >= 0 && ownFolder(use, 0);
	};
	// Whether the name at tokens[at] is bound by a const declaration to the module's own folder
	// (import.meta.dirname, dirname(fileURLToPath(import.meta.url))), or to path.join or path.resolve
	// of such a name or of the folder itself with literal segments.
	const ownFolder = (at: number, depth: number): boolean => {
		if (depth > 4) return false;
		const site = bindingAt(at);
		const bound = site < 0 ? null : constValue(site);
		if (bound === null) return false;
		const base = rendered(text, tokens, bound[0], bound[1]);
		if (
			/^(?:path \. )?(?:dirname \( fileURLToPath \( import \. meta \. url \) \)|import \. meta \. dirname)$/.test(
				base,
			)
		) {
			return !base.includes("fileURLToPath") || spelled(tokens, "fileURLToPath");
		}
		const joined =
			/^path \. (?:resolve|join) \( (import \. meta \. dirname|\w+)((?: , "[\w.-]+")+)? \)$/.exec(
				base,
			);
		if (joined === null) return false;
		if (joined[1] === "import . meta . dirname") return true;
		const name = tokens.findIndex(
			(token, k) => k >= bound[0] && k < bound[1] && isName(token, joined[1] ?? ""),
		);
		return name >= 0 && ownFolder(name, depth + 1);
	};
	// Whether a runner's call starts a child the reader can't read, or one the child rules refuse.
	const refused = (shape: RunnerShape, args: readonly (readonly [number, number])[]): boolean => {
		const bounds = shape.bounds ?? [];
		if (shape.cmd !== undefined && dockerCommand(shape, args)) return true;
		if (shape.dockerfile !== undefined) {
			const value = placed(args, shape.dockerfile);
			if (value === "unread" || (typeof value === "object" && "params" in value)) return true;
			if (typeof value === "object") {
				const literal = folded(value.range[0], value.range[1]) !== null;
				if (!literal && !(bounds.includes("file-text") && fileText(value.range))) return true;
			}
		}
		const program = programOf(shape, args);
		if (program === null) return true;
		// A program that runs code whatever its words, where the caller names it or gives it words.
		if (program === "code") {
			const named = shape.program.startsWith("@") && placed(args, shape.program) !== "absent";
			const given =
				shape.words !== undefined || (shape.first ?? []).some((word) => word.startsWith("@"));
			return named || given;
		}
		const read = callerWords(shape, args);
		if (read === null) {
			if (program === "other") return false;
			return !(bounds.includes("forwarded") && wordsForwarded(shape, args));
		}
		if (program === "git") {
			if (read.some((item) => item.spread)) return true;
			const words = read.map((item) => item.word);
			return gitCode(bounds.includes("identity") ? withoutIdentity(words) : words.map(placedWord));
		}
		if (program === "node") return nodeWords(read, bounds);
		if (program === "docker" && read.some((item) => item.spread)) return true;
		const literal = read.flatMap((item) => (item.word === null ? [] : [item.word]));
		return wordsCode(literal) || codeFlag(read.map((item) => placedWord(item.word)));
	};
	// Whether Node's words may give it code or a script the reader can't read: an eval, print or stdin
	// flag; a word the reader can't read before or at the script, past options that each hold their
	// value (--name=value), unless it is the script and the row bounds it as the caller's own file; and
	// after an option that may take the next word as its value, any word it can't read or any such
	// flag at all, since the script can't be told from that value.
	const nodeWords = (read: readonly Word[], bounds: readonly RunnerBound[]): boolean => {
		let held = true;
		for (const [k, item] of read.entries()) {
			if (item.word === null) {
				if (!held) return true;
				return !(bounds.includes("own-file") && ownFile(item.range));
			}
			if (NODE_CODE.test(item.word)) return true;
			if (item.word.startsWith("-")) {
				held &&= item.word.includes("=");
				continue;
			}
			if (held) return false;
			return read.slice(k + 1).some((rest) => rest.word === null || NODE_CODE.test(rest.word));
		}
		return false;
	};
	// Whether the words a call gives are the caller's own runner's words parameter, at the place its
	// own row reads them.
	const wordsForwarded = (
		shape: RunnerShape,
		args: readonly (readonly [number, number])[],
	): boolean => {
		if (shape.words === undefined || shape.words.endsWith("+") || shape.drop !== undefined) {
			return false;
		}
		const value = placed(args, shape.words);
		if (typeof value !== "object") return false;
		const params = "params" in value ? value.params : [parameterAt(value.range)];
		return params.every((param) => param !== null && forwarded(param, "words"));
	};
	// The parameter of the caller's own exported function that tokens[range] is, as "f@0"; null for
	// any other value.
	const parameterAt = (range: readonly [number, number]): string | null => {
		const [from, to] = bare(range[0], range[1]);
		if (to !== from + 1 || tokens[from]?.type !== "name") return null;
		const site = bindingAt(from);
		const param = site < 0 ? null : parameter(site);
		const fn = param === null ? null : functionName(param.open);
		return param === null || fn === null || !fn.exported ? null : `${fn.name}@${param.index}`;
	};
	// Whether a docker spec's command is one the reader can't read: a program it can't read as a
	// literal or the row bounds, or a shell's, an interpreter's or Node's code it can't fold.
	const dockerCommand = (
		shape: RunnerShape,
		args: readonly (readonly [number, number])[],
	): boolean => {
		const value = placed(args, shape.cmd ?? "");
		if (value === "absent") return false;
		if (value === "unread" || "params" in value) return true;
		const list = wordsOf(value.range[0], value.range[1]);
		if (list === null) return true;
		const [first, ...rest] = list;
		const [from, to] = bare(value.range[0], value.range[1]);
		const element =
			isPunct(tokens[from], "[") && argumentsOf(tokens, from).close === to - 1
				? argumentsOf(tokens, from).args[0]
				: undefined;
		let program: RunnerProgram;
		if (first !== null && first !== undefined) program = kindOf(first);
		else if (element === undefined || spread(element[0])) return true;
		else {
			const values = origins(element[0], element[1]);
			if (!allowed(values, shape.bounds ?? [], "cmd")) return true;
			program = "node";
		}
		if (program === "code") return rest.some((word) => word === null);
		if (program !== "node") return false;
		for (const word of rest) {
			if (word === null) return true;
			if (NODE_CODE.test(word)) continue;
			if (!word.startsWith("-")) return false;
		}
		return false;
	};
	// The dot the scanner keeps of an optional chain before a (, a [ or type arguments.
	const chained = (end: number): number => {
		const opens = ["(", "[", "<"].some((mark) => isPunct(tokens[end + 2], mark));
		return opens && isPunct(tokens[end + 1], ".") ? end + 1 : end;
	};
	// The key in the brackets at tokens[open]: a whole string's, or a string's that the file's one
	// binding of a name, a const, holds; null for any other.
	const keyIn = (open: number): string | null => {
		const { close } = argumentsOf(tokens, open);
		const [key, name] = [tokens[open + 1], tokens[open + 1]?.value ?? ""];
		if (step(tokens, open + 1) !== close) return null;
		if (key?.type === "string") return wordAt(tokens, found, open + 1);
		const sites = new Map<string, number>();
		const literals = key?.type === "name" ? (constants(tokens, sites).get(name) ?? []) : [];
		const [site, ...others] = bindingSites(tokens, name);
		if (literals.length !== 1 || others.length > 0 || sites.get(name) !== site) return null;
		return wordAt(tokens, found, literals[0]?.at ?? -1);
	};
	// What the name at tokens[k] gives, past its wrappers and the members it reads of a namespace: null
	// for one of two runners, or for a member the reader can't tell; where that starts and ends, and
	// whether it takes a value.
	const mentioned = (k: number) => {
		let [start, end] = [k, k];
		let value = exportAt(k, k);
		let takes = takesValue(value);
		while (isSpace(value)) {
			const ref = unwrapped(tokens, start, end, names);
			const at = chained(ref.end) + 1;
			const named = isPunct(tokens[at], ".") && tokens[at + 1]?.type === "name";
			if (!named && !isPunct(tokens[at], "[")) break;
			const key = named ? (tokens[at + 1]?.value ?? "") : keyIn(at);
			value = key === null ? null : value.space.get(key);
			if (value !== null) takes = takesValue(value);
			start = ref.start;
			end = named ? at + 1 : argumentsOf(tokens, at).close;
		}
		return { value, takes, start, end };
	};
	// The names a clause lists or binds, the module exports, or a const declaration binds here, which
	// are no uses.
	const handed = ownExports(tokens, found);
	const listed = new Set([...bound, ...handed].map(({ at }) => at));
	for (const { at, from } of clausesOf(tokens, found))
		for (let k = at; k <= from; k++) listed.add(k);
	const uses = (k: number): boolean => {
		const dotted = isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".");
		return tokens[k]?.type === "name" && !dotted && !isPunct(tokens[k - 1], "#") && !listed.has(k);
	};
	// A const name or pattern bound to a namespace is read as an import of what it takes, unless the
	// module exports one of its names.
	const taken = new Map<number, RunnerSpace>();
	for (const k of tokens.keys()) {
		if (!uses(k)) continue;
		const { value, start, end } = mentioned(k);
		if (!isSpace(value)) continue;
		const given = constNames(tokens, found, unwrapped(tokens, start, end, names));
		const kept = given?.every(
			(name) => !handed.some((own) => own.name === name.local) && bind(value.space, name),
		);
		if (kept === true) taken.set(k, value.space);
	}
	for (const { at } of bound) listed.add(at);
	// Whether the call-like tokens from the name at tokens[k] to their ( at tokens[open] declare a
	// function or a member of that name.
	const declared = (k: number, open: number): boolean => {
		const before = tokens[k - 1];
		const word = isPunct(before, "*") ? k - 2 : k - 1;
		const member = memberDot(tokens, word - 1) || isPunct(tokens[word - 1], "#");
		if (isName(tokens[word], "function") && !member) return true;
		const after = tokens[argumentsOf(tokens, open).close + 1];
		const leads =
			["{", ",", ";", "}"].some((mark) => isPunct(before, mark)) ||
			MEMBER_MODIFIERS.has(before?.value ?? "");
		const bodied = isPunct(after, "{") || isPunct(after, ":");
		return leads && bodied && holdsMembers(tokens, openerBefore(tokens, k));
	};
	// Whether a mention of a runner that isn't called hands it to nothing: a typeof, a comparison, an
	// in test, a mock's state or setting, or an expect matcher that runs nothing; another thing's name
	// (a declaration's, a key's, a type's); or a namespace whose names a const takes, or that vi.spyOn
	// replaces another member of.
	const inert = (
		k: number,
		value: RunnerExport,
		{ place, at, name, ref: { start, end } }: Read,
	): boolean => {
		const [before, next, after] = [tokens[start - 1], tokens[end + 1], tokens[end + 2]];
		if (place === "mock") return name === "mock" || mockCalls(tokens, start, at);
		const keyed = isPunct(next, "[") && !isPunct(after, "]");
		if (isPunct(next, ".") || keyed || next?.type === "string") return false;
		if (["typeof", "compare", "expect"].includes(place) || isName(before, "in")) return true;
		if (isPunct(next, "=") && !isPunct(after, "=")) return true;
		const words = ["const", "let", "var", "function", "class", "enum", "type", "interface"];
		const declares = [...words, "namespace", "module"].some((word) => isName(before, word));
		if (declares || patternName(tokens, start)) return true;
		const leads =
			["{", ",", ";", "}", "(", "["].some((mark) => isPunct(before, mark)) ||
			MEMBER_MODIFIERS.has(before?.value ?? "");
		const optional = isPunct(next, "?") && (isPunct(after, ":") || isPunct(after, "("));
		if (leads && (isPunct(next, ":") || optional)) return true;
		if (isSpace(value)) {
			if (taken.get(k) === value.space) return true;
			const mocker = memberDot(tokens, start - 5) ? "" : (tokens[start - 4]?.value ?? "");
			const spied = isName(tokens[start - 2], "spyOn") && memberDot(tokens, start - 3);
			if (!spied || !names.mockers.has(mocker) || !isPunct(before, "(")) return false;
			const member = isPunct(next, ",") ? wordAt(tokens, found, end + 2) : null;
			return after?.type === "string" && member !== null && !takesValue(value.space.get(member));
		}
		// A type: of a declared name, a parameter or a class's field, or a function's return type before
		// its body.
		if (!isPunct(before, ":")) return false;
		const field = tokens[start - (isPunct(tokens[start - 2], "?") ? 4 : 3)];
		if (isPunct(field, ";") || isPunct(field, "}") || MODIFIERS.has(field?.value ?? ""))
			return true;
		const returned = isPunct(tokens[start - 2], ")");
		return annotation(tokens, start) && (!returned || (isPunct(next, "{") && next?.line !== true));
	};
	for (const k of tokens.keys()) {
		if (!uses(k)) continue;
		const { value, takes, start, end } = mentioned(k);
		const returns = value !== null && typeof value === "object" && "returns" in value;
		if (value === undefined || returns) continue;
		registry ??= registers(tokens);
		const use = readAt(tokens, found, names, start, end, registry);
		const { ref } = use;
		const open = isSpace(value) ? -1 : callAfter(tokens, chained(ref.end));
		if (open >= 0 && ref.start === k && ref.end === k && declared(k, open)) continue;
		// The last place of a comma group is an expression that ends in the runner, not its name.
		const grouped = tokens.slice(ref.start, start).some((token) => isPunct(token, ","));
		if (open < 0 || grouped || value === null || typeof value === "string" || isSpace(value)) {
			if (open < 0 && (inert(k, value, use) || (!takes && plainUse(tokens, ref)))) continue;
			const call = tokens[k]?.value ?? "";
			items.push({ call, why: "unread", tokens: useText(text, tokens, k) });
			continue;
		}
		const { args, close } = argumentsOf(tokens, open);
		if (refused(value, args)) {
			const name = rendered(text, tokens, ref.start, ref.end + 1).replace(/ /g, "");
			const written = rendered(text, tokens, ref.start, close + 1);
			items.push({ call: name, why: "unread", tokens: written });
		}
	}
	// A JSX element's name makes no token.
	for (const [, name = ""] of options.jsx === true ? text.matchAll(ELEMENT_NAME) : []) {
		const space = spaces.get(name);
		if (!takesValue(space === undefined ? shapes.get(name) : { space })) continue;
		items.push({ call: name, why: "unread", tokens: `<${name}` });
	}
	return items;
}

// A JSX element's name past the blanks and comments after its <, a blank being one TypeScript reads as
// one: \s, U+0085 or U+200B.
const ELEMENT_NAME =
	/<(?:[\s\u0085\u200b]|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\n\r\u2028\u2029]*[\n\r\u2028\u2029])*((?:(?![\s\u0085\u200b])[\w$\u0080-\uffff])+)/g;

// Whether tokens[at] is what a const, let or var pattern binds: an element of its bracket, or what a
// key or a rest names there, at any depth.
function patternName(tokens: readonly Token[], at: number): boolean {
	const open = openerBefore(tokens, at);
	const braces = isPunct(tokens[open], "{");
	if (!braces && !isPunct(tokens[open], "[")) return false;
	const element = argumentsOf(tokens, open).args.find(([from, to]) => from <= at && at < to);
	const [from] = element ?? [-1];
	const key = isPunct(tokens[at - 2], "]") ? matchingOpener(tokens, at - 2) : at - 2;
	const named = braces && isPunct(tokens[at - 1], ":") && key === from;
	if (at !== from && !named && !(isPunct(tokens[from], ".") && at === from + 3)) return false;
	const lead = ["const", "let", "var"].some((word) => isName(tokens[open - 1], word));
	return (lead && !memberDot(tokens, open - 2)) || patternName(tokens, open);
}

// Whether a statement that starts at tokens[start] only calls a mock's own members, from the one at
// tokens[at] on: each call hands on the mock.
function mockCalls(tokens: readonly Token[], start: number, at: number): boolean {
	for (let end = at; ; ) {
		const call = callAfter(tokens, end);
		if (call < 0 || !/^mock/.test(tokens[end]?.value ?? "")) return false;
		const { close } = argumentsOf(tokens, call);
		if (!isPunct(tokens[close + 1], ".")) {
			return startsStatement(tokens, start) && endsAfter(tokens, close);
		}
		end = close + 2;
	}
}

// Whether a mention of a runner that takes nothing of its caller's is one of the uses files make of
// it: a call's whole argument, a parameter's default value, an object literal's member, or a list's
// element that is one of its members read by a key.
function plainUse(tokens: readonly Token[], { start, end: last }: Reference): boolean {
	const open = openerBefore(tokens, start);
	const keyed = isPunct(tokens[last + 1], "[");
	const end = keyed ? argumentsOf(tokens, last + 1).close : last;
	const [from = -1] = argumentsOf(tokens, open).args.find(([, to]) => to === end + 1) ?? [];
	if (from < 0) return false;
	if (keyed || isPunct(tokens[open], "[")) {
		return keyed && from === start && !memberBracket(tokens, open);
	}
	if (isPunct(tokens[open], "{")) {
		const valued = from + 2 === start && isPunct(tokens[from + 1], ":");
		return (from === start || valued) && holdsMembers(tokens, open);
	}
	if (isPunct(tokens[start - 1], "=")) return parameterAt(tokens, start, end) !== null;
	const callee = calleeEnd(tokens, open);
	const through = ["apply", "bind", "call", "construct"].includes(tokens[callee]?.value ?? "");
	return from === start && endsValue(tokens, callee) && !through;
}

// Whether the { at tokens[open] holds members, not statements: an object literal's or an object
// type's, told by the mark or word before it, or the body of a class or an interface, told by the
// words of its head.
function holdsMembers(tokens: readonly Token[], open: number): boolean {
	const before = tokens[open - 1];
	if (!isPunct(tokens[open], "{") || before === undefined) return false;
	if (["(", "[", ",", "=", "?", "|", "&", "<"].some((mark) => isPunct(before, mark))) return true;
	if (["return", "default", "as", "satisfies"].some((word) => isName(before, word))) {
		return tokens[open]?.line !== true;
	}
	const around = openerBefore(tokens, open);
	if (isPunct(before, ":")) {
		return (
			isPunct(tokens[around], "(") || isPunct(tokens[around], "[") || holdsMembers(tokens, around)
		);
	}
	return headedByClass(tokens, open);
}

// Whether the words before the { at tokens[open] are the head of a class or an interface.
function headedByClass(tokens: readonly Token[], open: number): boolean {
	const around = openerBefore(tokens, open);
	for (let at = open - 1; at > around; at--) {
		if ([";", "{", "}"].some((mark) => isPunct(tokens[at], mark))) return false;
		const heads = isName(tokens[at], "class") || isName(tokens[at], "interface");
		if (!heads || memberDot(tokens, at - 1)) continue;
		const clause = (k: number): boolean =>
			isName(tokens[k], "extends") || isName(tokens[k], "implements");
		let next = at + 1;
		if (tokens[next]?.line === true) return false;
		if (tokens[next]?.type === "name" && !clause(next)) next++;
		else if (isName(tokens[at], "interface")) return false;
		if (isPunct(tokens[next], "<")) next = typeArgumentsEnd(tokens, next) + 1;
		const plain = !tokens.slice(next, open).some((token) => isName(token, "function"));
		return next === open || (clause(next) && plain);
	}
	return false;
}

// The methods of a list, map or object that read it and add nothing to it.
const LIST_READS = new Set([
	...["at", "get", "has", "map", "flatMap", "filter", "find", "findLast", "findIndex", "slice"],
	...["join", "includes", "indexOf", "lastIndexOf", "forEach", "some", "every", "entries"],
	...["keys", "values", "reduce", "toSorted", "toReversed", "concat", "flat", "toString"],
]);

// What a program's name makes a runner's child, by the file it names.
function kindOf(program: string): RunnerProgram {
	const segment = segmentOf(program);
	if (GIT_NAME.test(segment)) return "git";
	if (NODE_NAME.test(segment)) return "node";
	if (/^docker(?:\.exe)?$/i.test(segment)) return "docker";
	const runs =
		SHELL_NAME.test(segment) ||
		INTERPRETER_NAME.test(segment) ||
		BATCH.test(segment) ||
		wrapperName(segment);
	return runs ? "code" : "other";
}

// A word of a runner's child: its text, or null where the reader can't fold it; its tokens; and
// whether it is a spread the reader can't read as a list.
interface Word {
	readonly word: string | null;
	readonly range: readonly [number, number] | null;
	readonly spread: boolean;
}

// A word as gitCode reads it: one the reader can't fold is unplaced.
const placedWord = (word: string | null): string => word ?? UNPLACED_PROGRAM;

// git's words without each -c user.name=<literal> and -c user.email=<literal> pair before its
// command word; a word the reader can't read stays unplaced.
function withoutIdentity(words: readonly (string | null)[]): string[] {
	const kept: string[] = [];
	let command = false;
	for (let k = 0; k < words.length; k++) {
		const word = words[k];
		const value = words[k + 1];
		if (
			!command &&
			word === "-c" &&
			typeof value === "string" &&
			/^user\.(?:name|email)=/i.test(value)
		) {
			k++;
			continue;
		}
		if (
			!command &&
			typeof word === "string" &&
			!word.startsWith("-") &&
			!GIT_VALUED.has(words[k - 1] ?? "")
		) {
			command = true;
		}
		kept.push(word ?? UNPLACED_PROGRAM);
	}
	return kept;
}

// Whether the value that ends at tokens[close] loads node:child_process: a call of one literal that
// names it (require("node:child_process") and the like), and an import() of it with attributes, in
// parentheses or not, after an await or not.
function childModuleCall(
	tokens: readonly Token[],
	found: readonly Scanned[],
	close: number,
): boolean {
	if (!isPunct(tokens[close], ")")) return false;
	let open = openerOf(tokens, close);
	let end = close;
	// Whether the ( at tokens[at] opens a call, past type arguments before a literal.
	const called = (at: number): boolean => {
		const callee = tokens[tokens[at + 1]?.type === "string" ? calleeEnd(tokens, at) : at - 1];
		return callee?.type === "name" || isPunct(callee, ")");
	};
	// A group around the value: (await import(…)).
	while (!called(open)) {
		let inner = open + 1;
		if (isName(tokens[inner], "await")) inner++;
		end--;
		if (!isPunct(tokens[end], ")") || end <= inner) return false;
		open = openerOf(tokens, end);
		if (open < inner) return false;
	}
	const literal = tokens[open + 1];
	const attributed = isName(tokens[open - 1], IMPORT) && isPunct(tokens[open + 2], ",");
	if (literal?.type !== "string" || (soleEnd(tokens, open + 1) !== end && !attributed))
		return false;
	return CHILD_MODULES.has(found[literal.literal]?.value ?? "");
}

// The variables a write to process.env may not set, in any case as Windows reads names: Node's own
// (NODE_OPTIONS, NODE_PATH and the rest), npm's and pnpm's settings, which pnpm reads and hands its
// scripts (node-options among them), the system loader's (LD_ and DYLD_), the program search path,
// NoDefaultCurrentDirectoryInExePath, which decides whether Windows' spawn runs a program of the
// name it starts from the working folder before PATH (the gate starts git by its bare name), the
// shell Node starts a command in on Windows (ComSpec), and the variables npm and pnpm set to
// Node's own path, which the program reader takes for node; and the variables that give a program
// config or code to run: git's config (but GIT_CONFIG_NOSYSTEM, which only turns the system's off),
// the home and config folders it reads its global config from and the repository folders it reads a
// repository's config from, and the commands it runs (an ssh, an askpass, an editor, a pager, a
// diff, a proxy, its own programs' folder and the hooks of a new repository); cargo's home, whose
// config may set the rest, its compiler and doc tool, their wrappers and flags, which may name a
// linker, a target's or the host's runner, linker and flags, and its credential providers; the
// shells' startup files and options, and Perl's, Ruby's and Python's options and module paths;
// OpenSSL's config and its module and engine folders, which it loads code from. And every other
// variable that names a program, a config, a startup file, a library path or a folder one of these
// is taken from, for the programs a module may start and those they start: rustup's, CMake's and
// pkg-config's, by host and target too; the C and C++ tools and their flags, as the cc crate,
// CMake and make read them, by host, by target and per target; the MSVC tools' options, search
// paths and install folders, and the program files folder vswhere is found in; GCC's, collect2's
// and make's; .NET's runtime hooks and profilers; the app data folders pnpm and Python read a
// config or a module from, pnpm's, corepack's and npm's own, and the XDG data and cache folders;
// zsh's startup folder, glibc's conversion modules, PowerShell's module path and GnuPG's home;
// the protocols git may run a command for; Python's user base and the rest that name code it
// loads; Java's and Gradle's options and homes and the Android SDK and NDK; and cargo's own path,
// its target folders and the linker the cc crate reads. With them, the cc crate's CUDA compiler,
// tool prefix, sysroots and Apple SDK and developer folders, and what the compilers it runs read
// by themselves: Clang's override options, Zig's and Emscripten's library, config, port, cache,
// tool folders and wrapper, the Windows SDK's and the MSVC tools' folders and versions, and the
// external headers; cargo's rustdoc flags by target, its aliases, credential aliases and doc
// browser; npm's prefix and destination folders; make's shell; zsh's function path, bash's
// loadable builtins path and readline's config; and git's test fsmonitor hook and less's options,
// input processors and key files.
// Every process the module starts after the write inherits them, and Vitest's test processes
// inherit a runner config's or a global setup's.
const LOADING_VARIABLES = new RegExp(
	[
		"^(?:node_|npm_config_|pnpm_config_|ld_|dyld_)",
		"^(?:path(?:ext)?|node|npm_node_execpath)$",
		"^nodefaultcurrentdirectoryinexepath$",
		"^comspec$",
		"^git_config(?!_nosystem$)\\w*$",
		"^(?:home|homedrive|homepath|userprofile|xdg_config_home|git_dir|git_common_dir)$",
		"^git_(?:ssh|ssh_command|askpass|editor|sequence_editor|pager|external_diff|proxy_command)$",
		"^(?:git_exec_path|git_template_dir|ssh_askpass|editor|visual|pager)$",
		"^(?:cargo_home|rustc|rustdoc|rustc_wrapper|rustc_workspace_wrapper|rustflags|rustdocflags)$",
		"^cargo_build_(?:rustc|rustdoc|rustc_wrapper|rustc_workspace_wrapper)$",
		"^cargo_(?:build|encoded)_(?:rustflags|rustdocflags)$",
		"^cargo_(?:target_\\w+|host)_(?:runner|linker|rustflags)$",
		"^cargo_(?:registry|registries_\\w+)_(?:credential_provider|global_credential_providers)$",
		"^(?:bash_env|env|shellopts|bashopts|ps4|prompt_command)$",
		"^(?:perl5?opt|perl5?lib|perl5db|rubyopt|rubylib|python(?:startup|path|home|inspect))$",
		"^(?:openssl_conf|openssl_modules|openssl_engines)$",
		"^(?:rustup_|dotnet_|coreclr_|cor_|complus_|collect_)",
		"^(?:host_|target_)?(?:cmake|pkg_config)",
		"^(?:host_|target_)?(?:cc|cxx|ar|ranlib|cxxstdlib|(?:c|cxx|cpp|ld|ar|ranlib)flags)(?:_\\w+)?$",
		"^(?:asm\\w*|cudacxx|cudahostcxx|cudaflags|fc|fflags|hipcxx|hipflags|ispc|ispcflags)$",
		"^(?:objc|objcflags|objcxx|objcxxflags|rc|rcflags|swiftc|csflags)$",
		"^(?:link|_link_|lib|libpath|cl|_cl_|include|vcinstalldir|vsinstalldir|programfiles)$",
		"^(?:gcc_exec_prefix|gcc_compare_debug|compiler_path|library_path|cpath)$",
		"^(?:c|cplus|objc)_include_path$",
		"^(?:openssl_conf_include|localappdata|appdata|pnpm_home|corepack_home|npm_execpath)$",
		"^(?:xdg_data_home|xdg_cache_home|zdotdir|gconv_path|psmodulepath|gnupghome)$",
		"^python(?:userbase|pycacheprefix|platlibdir|breakpoint|warnings|executable)$",
		"^(?:java_tool_options|jdk_java_options|_java_options|java_home|java_opts|classpath)$",
		"^(?:gradle_opts|gradle_user_home|android_home|android_sdk_root|android_ndk_(?:home|root))$",
		"^(?:cargo|cargo_target_dir|cargo_build_target_dir|cargo_build_build_dir|rustc_linker)$",
		"^(?:git_allow_protocol|makeflags|mflags|gnumakeflags|makefiles)$",
		"^(?:host_|target_)?nvcc(?:_\\w+)?$",
		"^(?:cross_compile|wasi_sdk_path|wasi_sysroot|wasm_musl_sysroot|pauthtest_\\w+)$",
		"^(?:sdkroot|developer_dir|objcplus_include_path|external_include|ccc_override_options)$",
		"^(?:zig_lib_dir|zig_libc|emcc_cflags|emcc_local_ports|em_config|em_cache|em_ports)$",
		"^(?:em_llvm_root|em_compiler_wrapper|windowssdkdir|windowssdkversion|vctools\\w+)$",
		"^cargo_(?:target_\\w+|host)_rustdocflags$",
		"^(?:cargo_alias_\\w+|cargo_credential_alias_\\w+|cargo_doc_browser|browser)$",
		"^(?:prefix|destdir|shell|makeshell|fpath|bash_loadables_path|inputrc)$",
		"^(?:git_test_fsmonitor|less|lessopen|lessclose|lesskey\\w*)$",
	].join("|"),
	"i",
);
// process's members that give Node's own path, which the program reader takes for node.
const NODE_PATHS = ["execPath", "argv0", "argv"];
// The keyed calls that set or replace the key they name of the object they are given first.
const KEYED_SETTERS = new Set([
	...["Object.defineProperty", "Reflect.set", "Reflect.defineProperty", "Reflect.deleteProperty"],
	"vi.spyOn",
]);

// Whether the reference tokens[s, e] is the whole value a destructuring reads its names from: in a
// declaration or an assignment, whose pattern reads the value's members and writes none.
function destructured(tokens: readonly Token[], s: number, e: number): boolean {
	if (!isPunct(tokens[s - 1], "=") || !endsAfter(tokens, e)) return false;
	const declared = declaredTarget(tokens, s - 1);
	if (declared !== null) return declared.pattern;
	const pattern = isPunct(tokens[s - 2], "]") || isPunct(tokens[s - 2], "}");
	return pattern && !castBefore(tokens, s - 1);
}

// The value of the declarator that holds the reference tokens[s, e] as a branch of a conditional or
// an operand of ??, || or && at the value's own level, as its first token and its last; null for
// any other place. The value then stands for the reference, which it may be.
function declaredOperand(
	tokens: readonly Token[],
	s: number,
	e: number,
): readonly [number, number] | null {
	for (let k = s - 1; k >= 0 && k > s - 256; k--) {
		const token = tokens[k];
		if (token === undefined || isPunct(token, ";")) return null;
		if (token.type === "punct" && CLOSERS.has(token.value)) {
			k = matchingOpener(tokens, k);
			continue;
		}
		if (token.type === "punct" && OPENERS.has(token.value)) return null;
		if (!isPunct(token, "=") || declaredTarget(tokens, k) === null) continue;
		const end = valueEnd(tokens, k + 1);
		if (e >= end) return null;
		const operator = topLevel(
			tokens,
			k + 1,
			end,
			(mark, at) =>
				conditional(tokens, mark, at) ||
				(isPunct(mark, "?") && isPunct(tokens[at + 1], "?")) ||
				(isPunct(mark, "|") && isPunct(tokens[at + 1], "|")) ||
				(isPunct(mark, "&") && isPunct(tokens[at + 1], "&")),
		);
		return operator < 0 ? null : [k + 1, end - 1];
	}
	return null;
}

// Whether the reference tokens[s, e] is compared where it stands and handed to nothing else: the
// argument of toBe, an element of an array literal whose includes, indexOf or lastIndexOf is called
// in place, or the first argument of one of those called on an array literal.
function comparedIn(tokens: readonly Token[], s: number, e: number): boolean {
	const searches = (dot: number): boolean =>
		isPunct(tokens[dot], ".") &&
		["includes", "indexOf", "lastIndexOf"].includes(tokens[dot + 1]?.value ?? "") &&
		isPunct(tokens[dot + 2], "(");
	const open = openerBefore(tokens, s);
	const { args, close } = open < 0 ? { args: [], close: -1 } : argumentsOf(tokens, open);
	const whole = args.some(([from, to]) => from === s && to === e + 1);
	if (!whole) return false;
	if (isPunct(tokens[open], "(")) {
		if (isName(tokens[open - 1], "toBe") && memberDot(tokens, open - 2)) return args.length === 1;
		const receiver = open - 3;
		return (
			searches(open - 2) &&
			args[0]?.[0] === s &&
			isPunct(tokens[receiver], "]") &&
			!memberBracket(tokens, matchingOpener(tokens, receiver))
		);
	}
	return isPunct(tokens[open], "[") && !memberBracket(tokens, open) && searches(close + 1);
}

// Whether tokens[at] is the first argument of one of KEYED_SETTERS.
function keyedSetter(tokens: readonly Token[], at: number): boolean {
	const open = at - 1;
	const callee = `${tokens[open - 3]?.value}.${tokens[open - 1]?.value}`;
	if (!isPunct(tokens[open], "(") || !memberDot(tokens, open - 2)) return false;
	return KEYED_SETTERS.has(callee) && argumentsOf(tokens, open).args[0]?.[0] === at;
}

// The calls that set any of an object's keys, given it first.
const ENVIRONMENT_SETTERS = new Set([
	...["Object.assign", "Object.defineProperty", "Object.defineProperties"],
	...["Reflect.set", "Reflect.defineProperty"],
]);

// Whether the member that ends at tokens[at] is written (writeOf) but by a delete, which `deleted`
// finds, or stands anywhere in a pattern that is assigned, where it may be a default's value too.
function memberWritten(tokens: readonly Token[], at: number): boolean {
	const write = writeOf(tokens, at, true);
	return write !== null && write.kind !== "deleted";
}

// process.env, and process.execArgv, by any form builtinUses reads, and the names a module binds to
// either: a pattern of process, an import of node:process's member, and an alias the reader follows.
// Each reference as its first token and its last, by the member.
function processMembers(
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): ReadonlyMap<string, readonly (readonly [number, number])[]> {
	const refs = new Map<string, (readonly [number, number])[]>(
		["env", "execArgv", ...NODE_PATHS, "metaEnv"].map((member) => [member, []]),
	);
	// The names bound to one, each with the members and the blocks it holds them in.
	const aliases = new Map<string, { readonly member: string; readonly scope: Block }[]>();
	const whole: Block = { start: 0, end: tokens.length };
	let bound = 0;
	const bind = (name: string, member: string, scope: Block): void => {
		const held = aliases.get(name) ?? [];
		if (held.some((known) => known.member === member && known.scope.start === scope.start)) return;
		aliases.set(name, [...held, { member, scope }]);
		bound++;
	};
	for (const use of builtinUses(tokens, found)) {
		const list = use.module === "process" ? refs.get(use.member ?? "") : undefined;
		if (list === undefined || use.member === null) continue;
		const { at } = use;
		if (use.keyed) list.push([chainStart(tokens, at - 1), argumentsOf(tokens, at).close]);
		else if (memberDot(tokens, at - 1)) list.push([chainStart(tokens, at), at]);
		// The first argument of a keyed call that names the member: Object.defineProperty(process, …).
		else if (tokens[at]?.value !== use.member) list.push([at, at]);
		else {
			// A pattern's or an import clause's name, under its own name or another, in the whole file.
			const renamed = isName(tokens[at + 1], "as") || isPunct(tokens[at + 1], ":");
			const local = renamed ? tokens[at + 2] : tokens[at];
			if (local?.type === "name") bind(local.value, use.member, whole);
		}
	}
	// import.meta.env, which Vitest makes a view of process.env: by name, past a non-null assertion
	// and an optional chain.
	for (const [k, token] of tokens.entries()) {
		if (!isName(token, IMPORT) || memberDot(tokens, k - 1) || !isPunct(tokens[k + 1], ".")) {
			continue;
		}
		if (!isName(tokens[k + 2], "meta")) continue;
		let at = k + 3;
		if (isPunct(tokens[at], "!") && !isPunct(tokens[at + 1], "=")) at++;
		if (isPunct(tokens[at], "?") && isPunct(tokens[at + 1], ".")) at++;
		if (isPunct(tokens[at], ".") && isName(tokens[at + 1], "env")) {
			refs.get("metaEnv")?.push([k, at + 1]);
		}
	}
	if (aliases.size === 0 && [...refs.values()].every((list) => list.length === 0)) return refs;
	// A name a plain const declaration binds to one, past its wrappers; a parameter whose default it
	// is, in its function; and the parameter of a function the file declares that it is given to.
	for (let last = -1; last !== bound; ) {
		last = bound;
		for (const [member, list] of refs) {
			for (const [start, end] of list) {
				const ref = unwrapped(tokens, start, end, names);
				const declared = constAt(tokens, ref.start, ref.end);
				const name = declared === null ? undefined : tokens[declared.name];
				if (name?.type === "name" && !declared?.exported) {
					bind(name.value, member, blockOf(tokens, declared?.name ?? 0));
				}
				const parameter = parameterAt(tokens, ref.start, ref.end);
				if (parameter !== null) bind(parameter.name, member, parameter.body);
				for (const given of givenTo(tokens, ref.start, ref.end))
					bind(given.name, member, given.body);
			}
		}
		for (const [k, token] of tokens.entries()) {
			const held = token.type === "name" ? aliases.get(token.value) : undefined;
			if (held === undefined || memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#")) continue;
			const members = held.filter(({ scope }) => scope.start <= k && k <= scope.end);
			const lead = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
			const key = isPunct(tokens[k + 1], ":") && lead;
			if (members.length === 0 || ownName(tokens, k) !== null || key || exportedFrom(tokens, k)) {
				continue;
			}
			for (const { member } of members) {
				const list = refs.get(member) ?? [];
				if (!list.some(([start]) => start === k)) list.push([k, k]);
			}
		}
	}
	return refs;
}

// A function's parameter whose default value is tokens[s, e]: (name = x) or (name: T = x), its name
// and the function from its parameters on, whose later defaults read it too; null for any other
// place.
function parameterAt(
	tokens: readonly Token[],
	s: number,
	e: number,
): { readonly name: string; readonly body: Block } | null {
	const next = tokens[e + 1];
	if (!isPunct(tokens[s - 1], "=") || !(isPunct(next, ",") || isPunct(next, ")"))) return null;
	const open = openerBefore(tokens, s);
	if (!isPunct(tokens[open], "(")) return null;
	if (!parameterList(tokens, open)) return null;
	const at = argumentsOf(tokens, open).args.find(([from, to]) => from < s && e < to)?.[0];
	const name = at === undefined ? undefined : tokens[at];
	if (name?.type !== "name" || typed(tokens, (at ?? 0) + 1) !== s - 1) return null;
	return { name: name.value, body: { start: open, end: scopeOf(tokens, at ?? 0).end } };
}

// The functions a file declares by name, function f(…) or const f = (…) =>, each name's tokens.
const DECLARED = new WeakMap<readonly Token[], ReadonlyMap<string, readonly number[]>>();
function declaredFunctions(tokens: readonly Token[]): ReadonlyMap<string, readonly number[]> {
	const known = DECLARED.get(tokens);
	if (known !== undefined) return known;
	const found = new Map<string, number[]>();
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name") continue;
		const declared =
			(isName(tokens[k - 1], "function") && isPunct(tokens[k + 1], "(")) ||
			(isName(tokens[k - 1], "const") &&
				isPunct(tokens[k + 1], "=") &&
				isPunct(tokens[k + 2], "("));
		if (declared) found.set(token.value, [...(found.get(token.value) ?? []), k]);
	}
	DECLARED.set(tokens, found);
	return found;
}

// The parameters tokens[s, e] is given to as a whole argument of a call of a function the file
// declares by name (function f(…) or const f = (…) =>), each with that function from its parameters
// on. None where the reader can't tell which parameter takes it, or what else reads it: a name the
// file binds more than once, a spread before the argument, a this parameter, and a function that
// names arguments.
function givenTo(
	tokens: readonly Token[],
	s: number,
	e: number,
): { readonly name: string; readonly body: Block }[] {
	const open = openerBefore(tokens, s);
	const callee = tokens[open - 1];
	if (!isPunct(tokens[open], "(") || callee?.type !== "name" || memberDot(tokens, open - 2)) {
		return [];
	}
	const args = argumentsOf(tokens, open).args;
	const index = args.findIndex(([from, to]) => from === s && to === e + 1);
	const spread = args.slice(0, index).some(([from]) => isPunct(tokens[from], "."));
	if (index < 0 || spread || bindingSites(tokens, callee.value).length !== 1) return [];
	const given: { readonly name: string; readonly body: Block }[] = [];
	for (const k of declaredFunctions(tokens).get(callee.value) ?? []) {
		if (k === open - 1) continue;
		const params = isPunct(tokens[k + 1], "(") ? k + 1 : k + 2;
		const listed = argumentsOf(tokens, params).args;
		const [from, to] = listed[index] ?? [];
		if (from === undefined || !parameterList(tokens, params)) continue;
		const name = tokens[from];
		const plain = name?.type === "name" && (to === from + 1 || isPunct(tokens[from + 1], ":"));
		const body: Block = { start: params, end: scopeOf(tokens, from).end };
		const unseen = tokens
			.slice(body.start, body.end)
			.some((token, at) => isName(token, "arguments") && !memberDot(tokens, params + at - 1));
		if (plain && !unseen && !isName(tokens[listed[0]?.[0] ?? -1], "this")) {
			given.push({ name: name.value, body });
		}
	}
	return given;
}

// The places process.env may be read in: a member by name or by a plain or constant key (its
// write read below), a spread into a new object, Object.keys, entries or values, typeof, a
// comparison that runs no hook, expect with a matcher that hands it to nothing, an alias the
// reader follows, and the first argument of Object.assign with object literals of plain keys.
// process.execArgv's: a member by name that reads it, or by a plain key, unwritten, a spread, and the
// same reads.
const PROCESS_PLACES: ReadonlySet<Place> = new Set([
	"typeof",
	"compare",
	"expect",
	"alias",
	"listing",
]);
// The members of an array that read it and change nothing.
const ARRAY_READS = new Set([
	...["at", "concat", "entries", "every", "filter", "find", "findIndex", "findLast"],
	...["findLastIndex", "flat", "flatMap", "forEach", "includes", "indexOf", "join", "keys"],
	...["lastIndexOf", "length", "map", "reduce", "reduceRight", "slice", "some", "toReversed"],
	...["toSorted", "toSpliced", "toString", "values", "with"],
]);
// Of those, the members that hand the array to their callback, by the callback's parameter that
// takes it: the third, and reduce's and reduceRight's fourth.
const ARRAY_CALLBACKS = new Map(
	[
		...["every", "filter", "find", "findIndex", "findLast", "findLastIndex", "flatMap", "forEach"],
		...["map", "some", "reduce", "reduceRight"],
	].map((name) => [name, name.startsWith("reduce") ? 3 : 2]),
);

// Whether the member of an array that ends at tokens[at], read by `name` (its own name, or a
// keyed member's key), hands the array to a callback that may change it: one of ARRAY_CALLBACKS not
// called in place, or called with anything but a function written there that takes fewer parameters
// than the one the array comes in, none of them a rest one, and, as a function expression, never
// reads arguments.
function handsArray(
	tokens: readonly Token[],
	at: number,
	name: string = tokens[at]?.value ?? "",
): boolean {
	const taken = ARRAY_CALLBACKS.get(name);
	if (taken === undefined) return false;
	if (!isPunct(tokens[at + 1], "(")) return true;
	const [callback] = argumentsOf(tokens, at + 1).args;
	if (callback === undefined) return false;
	const [start, end] = callback;
	if (!functionAt(tokens, start, end)) return true;
	let k = isName(tokens[start], "async") ? start + 1 : start;
	const expression = isName(tokens[k], "function");
	if (expression) {
		k++;
		if (isPunct(tokens[k], "*")) k++;
		if (tokens[k]?.type === "name") k++;
	}
	if (!isPunct(tokens[k], "(")) return taken < 1;
	const { args } = argumentsOf(tokens, k);
	if (args.length > taken || args.some(([from]) => isPunct(tokens[from], "."))) return true;
	for (let use = k; expression && use < end; use++) {
		if (isName(tokens[use], "arguments") && !memberDot(tokens, use - 1)) return true;
	}
	return false;
}

// Whether a keyed member of an array whose ] is tokens[close], by a key that gives `keys` (null for
// a key the reader can't read), may change the array, written or not: a call of it in place, through
// parentheses, a cast, a non-null assertion, an optional call's ?. or type arguments, or a template,
// which hands a method the array as its this, but of an index, a key that names a member but one of
// ARRAY_READS, and one of those that hands the array to a callback that may change it (handsArray).
function keyedChange(
	tokens: readonly Token[],
	keys: readonly string[] | null,
	close: number,
): boolean {
	let after = wrappedEnd(tokens, close) + 1;
	while (isPunct(tokens[after], ")")) after = wrappedEnd(tokens, after) + 1;
	// The scanner reads ?. as a dot before type arguments or a spaced (: a[k]?.<T>(b), a[k]?. (b).
	if (isPunct(tokens[after], ".") && ["<", "("].some((mark) => isPunct(tokens[after + 1], mark))) {
		after++;
	}
	const typed = isPunct(tokens[after], "<") ? typeArgumentsEnd(tokens, after) : -1;
	if (typed > 0 && isPunct(tokens[typed + 1], "(")) after = typed + 1;
	// A tagged template takes type arguments as a call does: a[k]<T>`…`. A template's token holds no
	// text, as only an empty string's does too.
	const tag = tokens[typed + 1];
	if (typed > 0 && tag?.type === "string" && tag.value === "") after = typed + 1;
	const called = isPunct(tokens[after], "(") || tokens[after]?.type === "string";
	if (keys === null) return called;
	return keys.some((key) => {
		if (/^\d+$/.test(key)) return called;
		return !ARRAY_READS.has(key) || handsArray(tokens, close, key);
	});
}

// Each use of process.env or process.execArgv that may set what Node, pnpm or the system's loader
// loads, or hands it where the reader can't read what is done with it: a member of process.env
// written or deleted by a name or a plain or constant key that is one of LOADING_VARIABLES or no
// plain name (PLAIN_VARIABLE), or by any other key, a member read by a key the reader can't read,
// one of OBJECT_MEMBERS read, process.env replaced, given to one of ENVIRONMENT_SETTERS but
// Object.assign with object literals of plain keys that are plain names and name none, and any
// use in no place PROCESS_PLACES names (an argument of any other call, a property's or a member
// assignment's value, an operand of ??, || or &&, a conditional's branch, an export, a
// destructuring, a for-in or for-of head, a with object); process.execArgv written, by a member, a
// key or a method that changes it, or used in no such place. Each through either by any form
// builtinUses reads, a name bound to it (a declaration, a pattern of process, an import of
// node:process's member) among them, past the wrappers that hand its value on unchanged.
function environmentWrites(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): Unplaced[] {
	const items: Unplaced[] = [];
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	const declaredAt = new Map<string, number>();
	const bound = constants(tokens, declaredAt);
	const registered = registers(tokens);
	const refs = processMembers(tokens, found, names);
	// The literal values a key holds: a plain string, or a top-level constant bound to literals.
	const keyValues = (open: number, close: number): readonly string[] | null => {
		const only = close === open + 2 ? tokens[open + 1] : undefined;
		if (only?.type === "string") {
			const word = wordAt(tokens, found, open + 1);
			return word === null ? null : [word];
		}
		if (only?.type === "value") return [String(Number(only.value))];
		const literals = only?.type === "name" ? bound.get(only.value) : undefined;
		if (literals === undefined || literals.length === 0) return null;
		// A name the file binds anywhere else (a parameter, a pattern, a loop's or a catch's binding, an
		// assignment) may hold another key where it is used.
		const name = only?.value ?? "";
		const others = bindingSites(tokens, name).some((site) => site !== declaredAt.get(name));
		if (others) return null;
		const words = literals.map(({ at }) => wordAt(tokens, found, at));
		return words.every((word) => word !== null) ? (words as string[]) : null;
	};
	// Whether the values Object.assign copies, tokens[from, close) after its first argument, are
	// object literals of plain keys that are plain names and name none of LOADING_VARIABLES.
	const plainSources = (sources: readonly (readonly [number, number])[]): boolean =>
		sources.every(([from, to]) => {
			if (!isPunct(tokens[from], "{") || argumentsOf(tokens, from).close !== to - 1) return false;
			return argumentsOf(tokens, from).args.every(([key, end]) => {
				const name = tokens[key]?.type === "punct" ? null : wordAt(tokens, found, key);
				const plain = isPunct(tokens[key + 1], ":") || end === key + 1;
				if (name !== null && !PLAIN_VARIABLE.test(name)) return false;
				return name !== null && plain && name !== "__proto__" && !LOADING_VARIABLES.test(name);
			});
		});
	// Whether a member of either environment is one of OBJECT_MEMBERS, by its name or a key's value.
	const handsOn = ({ at, name }: Read): boolean => {
		const keyed = isPunct(tokens[at], "[");
		const keys = keyed ? keyValues(at, argumentsOf(tokens, at).close) : [name ?? ""];
		return keys?.some((key) => OBJECT_MEMBERS.has(key)) === true;
	};
	for (const [start, end] of refs.get("env") ?? []) {
		const read = readAt(tokens, found, names, start, end, registered);
		const { start: s, end: e } = read.ref;
		if (read.place === "member" && handsOn(read)) {
			report("env", read.at);
			continue;
		}
		if (read.place === "member") {
			const keyed = isPunct(tokens[read.at], "[");
			const last = keyed ? argumentsOf(tokens, read.at).close : read.at;
			const values = keyed ? keyValues(read.at, last) : [read.name ?? ""];
			// A member read by a key the reader can't read hands process.env to nothing; a delete is a
			// write, which takes away what the variable held.
			if (!memberWritten(tokens, last) && !deleted(tokens, last)) continue;
			if (values === null) report("[computed]", read.at);
			else {
				for (const value of values) {
					if (!PLAIN_VARIABLE.test(value) || LOADING_VARIABLES.test(value)) report(value, read.at);
				}
			}
			continue;
		}
		// Replaced whole; a typeof before it names its type.
		if (read.place !== "typeof" && writtenAt(tokens, end)) {
			report("env", e);
			continue;
		}
		if (PROCESS_PLACES.has(read.place)) continue;
		if (read.place === "spread" && read.name === "{") continue;
		// A parameter's default, and a parameter of a function the file declares, read as above.
		if (parameterAt(tokens, s, e) !== null || givenTo(tokens, s, e).length > 0) continue;
		// Given first to a setter: Object.assign(process.env, …) and the like.
		const open = s - 1;
		const callee = `${tokens[open - 3]?.value}.${tokens[open - 1]?.value}`;
		const [first, ...rest] = isPunct(tokens[open], "(") ? argumentsOf(tokens, open).args : [];
		const setter =
			memberDot(tokens, open - 2) &&
			ENVIRONMENT_SETTERS.has(callee) &&
			first?.[0] === s &&
			first[1] === e + 1;
		const copies = setter && helperCall(tokens, open) === "Object.assign";
		if (copies && plainSources(rest)) continue;
		report(setter ? callee : "env", s);
	}
	// import.meta.env, which Vitest writes through to process.env: a member written or deleted by any
	// key (its proxy has no delete trap, so a delete takes the variable from process.env), one of
	// OBJECT_MEMBERS read, and any use in no place PROCESS_PLACES names, a setter's first argument and
	// the value replaced among them.
	for (const [start, end] of refs.get("metaEnv") ?? []) {
		const read = readAt(tokens, found, names, start, end, registered);
		const { start: s, end: e } = read.ref;
		if (read.place === "member" && handsOn(read)) {
			report("import.meta.env", read.at);
			continue;
		}
		if (read.place === "member") {
			const last = isPunct(tokens[read.at], "[") ? argumentsOf(tokens, read.at).close : read.at;
			if (memberWritten(tokens, last) || deleted(tokens, last)) report("import.meta.env", read.at);
			continue;
		}
		if (read.place !== "typeof" && writtenAt(tokens, end)) {
			report("import.meta.env", s);
			continue;
		}
		if (PROCESS_PLACES.has(read.place) || (read.place === "spread" && read.name === "{")) continue;
		if (parameterAt(tokens, s, e) !== null || givenTo(tokens, s, e).length > 0) continue;
		report("import.meta.env", s);
	}
	for (const [start, end] of refs.get("execArgv") ?? []) {
		const read = readAt(tokens, found, names, start, end, registered);
		if (read.place === "member") {
			const keyed = isPunct(tokens[read.at], "[");
			const last = keyed ? argumentsOf(tokens, read.at).close : read.at;
			const values = keyed ? keyValues(read.at, last) : null;
			const reads = keyed
				? values !== null && !keyedChange(tokens, values, last)
				: ARRAY_READS.has(read.name ?? "") && !handsArray(tokens, read.at);
			if (keyed && deleted(tokens, last)) {
				report("execArgv", read.at);
				continue;
			}
			if (!reads || memberWritten(tokens, last)) report("execArgv", read.at);
			continue;
		}
		const replaced = read.place !== "typeof" && writtenAt(tokens, end);
		if (!replaced && (PROCESS_PLACES.has(read.place) || read.place === "spread")) continue;
		report("execArgv", read.ref.start);
	}
	// Node's own path, as the program reader takes it: process.execPath and process.argv0 written,
	// and process.argv written by a member, an element or a method that changes it, or used in no
	// place PROCESS_PLACES names; each through a keyed setter's key too.
	for (const member of NODE_PATHS) {
		for (const [start, end] of refs.get(member) ?? []) {
			const read = readAt(tokens, found, names, start, end, registered);
			if (keyedSetter(tokens, read.ref.start)) {
				report(member, read.ref.start);
				continue;
			}
			if (read.place === "member") {
				const keyed = isPunct(tokens[read.at], "[");
				const last = keyed ? argumentsOf(tokens, read.at).close : read.at;
				const reads =
					member !== "argv" ||
					(keyed
						? !keyedChange(tokens, keyValues(read.at, last), last)
						: ARRAY_READS.has(read.name ?? "") && !handsArray(tokens, read.at));
				if (member === "argv" && keyed && deleted(tokens, last)) {
					report(member, read.at);
					continue;
				}
				if (!reads || (member === "argv" && memberWritten(tokens, last))) report(member, read.at);
				continue;
			}
			const { start: s, end: e } = read.ref;
			const named =
				member !== "argv" ||
				PROCESS_PLACES.has(read.place) ||
				read.place === "spread" ||
				destructured(tokens, s, e);
			const written = memberWritten(tokens, end) || deleted(tokens, end);
			if (written || !named) report(member, s);
		}
	}
	return items;
}

// The calls that give an object's prototype, and those that read the object they are given and
// hand nothing of it on but what they read.
const PROTOTYPE_CALLS = new Set(["getPrototypeOf"]);
// The keyed calls whose value is the key's value, or its descriptor.
const DESCRIBED = new Set([
	...["Reflect.get", "Object.getOwnPropertyDescriptor", "Reflect.getOwnPropertyDescriptor"],
]);
// The global object's constructors and namespaces, as Node 26 names them: a member of one by a key
// the reader can't read may be its prototype.
const GLOBAL_CONSTRUCTORS: ReadonlySet<string> = new Set(
	[
		"AbortController AbortSignal AggregateError Array ArrayBuffer AsyncDisposableStack",
		"Atomics BigInt BigInt64Array BigUint64Array Blob Boolean BroadcastChannel Buffer",
		"ByteLengthQueuingStrategy CloseEvent CompressionStream CountQueuingStrategy Crypto",
		"CryptoKey CustomEvent DOMException DataView Date DecompressionStream DisposableStack",
		"Error ErrorEvent EvalError Event EventTarget File FinalizationRegistry Float16Array",
		"Float32Array Float64Array FormData Function Headers Int16Array Int32Array Int8Array Intl",
		"Iterator JSON Map Math MessageChannel MessageEvent MessagePort Navigator Number Object",
		"Performance PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver",
		"PerformanceObserverEntryList PerformanceResourceTiming Promise Proxy QuotaExceededError",
		"RangeError ReadableByteStreamController ReadableStream ReadableStreamBYOBReader",
		"ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader",
		"ReferenceError Reflect RegExp Request Response Set SharedArrayBuffer Storage String",
		"SubtleCrypto SuppressedError Symbol SyntaxError Temporal TextDecoder TextDecoderStream",
		"TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController TypeError",
		"URIError URL URLPattern URLSearchParams Uint16Array Uint32Array Uint8Array",
		"Uint8ClampedArray WeakMap WeakRef WeakSet WebAssembly WebSocket WritableStream",
		"WritableStreamDefaultController WritableStreamDefaultWriter",
	]
		.join(" ")
		.split(" "),
);
const PROTOTYPE_READS = new Set([
	...["Object.getOwnPropertyDescriptor", "Object.getOwnPropertyDescriptors", "Object.keys"],
	...[
		"Object.getOwnPropertyNames",
		"Object.getOwnPropertySymbols",
		"Object.values",
		"Object.entries",
	],
	...[
		"Object.hasOwn",
		"Object.getPrototypeOf",
		"Object.isFrozen",
		"Object.isSealed",
		"Object.create",
	],
	...["Object.isExtensible", "Reflect.ownKeys", "Reflect.has", "Reflect.getOwnPropertyDescriptor"],
	...["Reflect.getPrototypeOf", "Reflect.get"],
]);
// The members that reach a prototype or the Function constructor from any value.
const INHERITED = new Set(["__proto__", "constructor", "prototype"]);
// The older methods of every object that set an accessor on it.
const ACCESSOR_SETTERS = new Set(["__defineGetter__", "__defineSetter__"]);
// The symbols Symbol holds, which no file can set.
const SYMBOLS = new Set([
	...["asyncDispose", "asyncIterator", "dispose", "hasInstance", "isConcatSpreadable", "iterator"],
	...["match", "matchAll", "replace", "search", "species", "split", "toPrimitive", "toStringTag"],
	"unscopables",
]);
// The calls that write a member of the object they are given first, or call it.
const MEMBER_SETTERS = new Set([
	...[...KEYED_SETTERS, ...ENVIRONMENT_SETTERS],
	...["Object.setPrototypeOf", "Reflect.setPrototypeOf", "Reflect.apply", "Reflect.construct"],
]);

// What a member's computed key may be: each string it may spell, none for a number, a symbol or a
// key its owner holds itself, and null where the reader can't read one; the names of INHERITED it is
// bound to, whatever else it may spell; and whether it spells a number or a regular expression, which
// no name of INHERITED holds, so that no join with it spells one.
interface Spelling {
	readonly words: readonly string[] | null;
	readonly named: readonly string[];
	readonly number: boolean;
}
const UNREAD: Spelling = { words: null, named: [], number: false };
const NAMELESS: Spelling = { words: [], named: [], number: false };
const NUMBER: Spelling = { words: [], named: [], number: true };

interface MemberKeys {
	// The key tokens[from, to] of a member of the value that ends at tokens[owner].
	readonly spelling: (from: number, to: number, owner: number) => Spelling;
	// Whether the value that ends at tokens[owner] is an object literal right before the member's
	// bracket, or one the file binds to a const once, exports nowhere and only reads, with no member of
	// INHERITED: a call of one of its members runs a function it holds, or one of Object's own.
	readonly literal: (owner: number) => boolean;
}

// The computed keys of a module's members: a plain string or template, a number or arithmetic, a
// symbol, a + join of keys, or a name each binding of which that may hold there is read. Such a
// binding is a declaration or an assignment of a key, an update, or what a for head, an array
// method's callback or a test table's (it.each) takes from a list: an array literal of keys, or the
// keys Object.keys, Object.entries or for-in lists of an object literal or of the owner itself. A
// const that holds a list or an object literal is read where the file only reads it.
function memberKeys(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	own: ReadonlySet<string>,
	importOf: (at: number) => ClassOrigin | null,
	valueStart: (end: number) => number,
): MemberKeys {
	interface Site {
		readonly at: number;
		// Where the binding holds, at least; null for an assignment or an update.
		readonly block: Block | null;
	}
	const whole: Block = { start: 0, end: tokens.length };
	const within = (from: number, to: number): [number, number] => valueWithin(tokens, from, to);
	const declares = (at: number): boolean =>
		["const", "let", "var"].some((word) => isName(tokens[at], word));
	// Whether tokens[at] is a name that is no member's.
	const lone = (at: number): boolean =>
		tokens[at]?.type === "name" &&
		!isPunct(tokens[at - 1], "#") &&
		(!isPunct(tokens[at - 1], ".") || isPunct(tokens[at - 2], "."));
	// Where a value from tokens[from] ends: past a line that goes on with in, instanceof or a template.
	const lineEnd = (from: number): number => {
		let end = valueEnd(tokens, from);
		while (
			isName(tokens[end], "in") ||
			isName(tokens[end], "instanceof") ||
			text[tokens[end]?.start ?? -1] === "`"
		) {
			end = valueEnd(tokens, end);
		}
		return end;
	};
	// The declared or assigned value from tokens[from], which ends before a line no value goes on
	// with (breaksLine).
	const valueFrom = (from: number): readonly [number, number] => {
		const end = lineEnd(from);
		for (let k = from + 1; k < end; k++) {
			const level = openerBefore(tokens, k) === openerBefore(tokens, from);
			if (level && breaksLine(tokens, k)) return [from, k - 1];
		}
		return [from, end - 1];
	};
	// Whether tokens[at] is the name, or ends the pattern, that a declarator with a value binds.
	const declaredAt = (at: number): boolean => {
		const equals = typed(tokens, at + 1);
		return isPunct(tokens[equals], "=") && declaredTarget(tokens, equals)?.at === at;
	};
	// The value of the declarator whose name is tokens[at], and whether it is a const's that no
	// export starts; null for a name with none.
	const declarator = (
		at: number,
	): { readonly fixed: boolean; readonly value: readonly [number, number] } | null => {
		const equals = typed(tokens, at + 1);
		const target = isPunct(tokens[equals], "=") ? declaredTarget(tokens, equals) : null;
		if (target?.at !== at) return null;
		const fixed = target.keyword === "const" && !target.exported;
		return { fixed, value: valueFrom(equals + 1) };
	};
	// Where the function whose parameters tokens[open, close] are ends; -1 where they are none.
	const functionEnd = (open: number, close: number): number => {
		if (statementHead(tokens, open)) return -1;
		const after = bodyAfter(tokens, close);
		const body = after >= 0 ? after : close + 1;
		if (isPunct(tokens[body], "{")) return argumentsOf(tokens, body).close;
		const arrow = isPunct(tokens[body], "=") && isPunct(tokens[body + 1], ">");
		return arrow ? lineEnd(body + 2) : -1;
	};
	const blockAround = (at: number): Block | null => {
		const lead = tokens[at - 1];
		if (isName(lead, "var") || isName(lead, "function") || imported(tokens, at)) return whole;
		if (typedLater(tokens, at) === "var") return whole;
		if (isPunct(tokens[at + 1], "=") && isPunct(tokens[at + 2], ">")) {
			return { start: at, end: lineEnd(at + 3) };
		}
		const next = isPunct(lead, ",") && declarator(at) !== null;
		let declared = declares(at - 1) || isName(lead, "class") || next;
		for (let open = openerBefore(tokens, at); open >= 0; open = openerBefore(tokens, open)) {
			const close = argumentsOf(tokens, open).close;
			if (blockAt(tokens, open)) return declared ? { start: open, end: close } : null;
			if (isName(tokens[open - 1], "var")) return whole;
			if (declares(open - 1)) declared = true;
			if (!isPunct(tokens[open], "(")) continue;
			const end = functionEnd(open, close);
			if (end >= 0) return { start: open, end };
			const loop = isName(tokens[open - 1], "for") && isPunct(tokens[close + 1], "{");
			if (loop && declared) return { start: open, end: argumentsOf(tokens, close + 1).close };
		}
		return declared ? whole : null;
	};
	// Whether the file binds the name tokens[at] where bindingSites reads no binding: by a later
	// declarator with a type (const a = 1, b: T = c), itself or in its pattern.
	const boundPast = (at: number): boolean => {
		for (let last = at, open = openerBefore(tokens, at); ; open = openerBefore(tokens, open)) {
			if (isPunct(tokens[last + 1], ":") && declaredAt(last)) return true;
			if (!isPunct(tokens[open], "{") && !isPunct(tokens[open], "[")) return false;
			last = argumentsOf(tokens, open).close;
		}
	};
	const sites = new Map<string, readonly Site[]>();
	const sitesOf = (name: string): readonly Site[] => {
		const known = sites.get(name);
		if (known !== undefined) return known;
		const bound = new Set(bindingSites(tokens, name));
		const read = placesOf(tokens, name)
			.filter((at) => lone(at) && (bound.has(at) || boundPast(at)))
			.filter((at) => {
				// A pattern's key, which binds nothing: { name: other }, { [name]: other }.
				const bracket = isPunct(tokens[at - 1], "[") && isPunct(tokens[at + 1], "]");
				const [start, end] = bracket ? [at - 1, at + 1] : [at, at];
				const lead = isPunct(tokens[start - 1], "{") || isPunct(tokens[start - 1], ",");
				const key = lead && isPunct(tokens[end + 1], ":");
				return !key || !isPunct(tokens[openerBefore(tokens, start)], "{") || declaredAt(end);
			})
			.map((at) => ({ at, block: blockAround(at) }));
		sites.set(name, read);
		return read;
	};
	const holds = (block: Block | null, at: number): boolean =>
		block !== null && block.start <= at && at <= block.end;
	// The bindings of the name tokens[at] that may hold there: declarations, and the assignments
	// where one of those holds.
	const holding = (at: number): readonly Site[] => {
		const all = sitesOf(tokens[at]?.value ?? "");
		const declared = all.filter(({ block }) => holds(block, at));
		const assigned = all.filter(
			(site) => site.block === null && declared.some(({ block }) => holds(block, site.at)),
		);
		return [...declared, ...assigned];
	};
	// Whether each use of the const tokens[site] binds, but its own, only reads the list or the object
	// it holds, or hands a call a list whose type forbids a change (as const).
	const kept = (site: number, list: boolean, readonly: boolean): boolean =>
		tokens.every((token, k) => {
			if (k === site || !isName(token, tokens[site]?.value ?? "") || !lone(k)) return true;
			if (isPunct(tokens[k + 1], ":") && keyed(tokens, k)) return true;
			if (!holding(k).some(({ at }) => at === site)) return true;
			const { place, at, name, ref } = readAt(tokens, found, names, k, k, false);
			if (place === "member") {
				const bracket = isPunct(tokens[at], "[");
				const last = bracket ? argumentsOf(tokens, at).close : at;
				if (memberWritten(tokens, last) || deleted(tokens, last)) return false;
				if (!list) return name?.startsWith("__") !== true;
				if (bracket) return !keyedChange(tokens, name === null ? null : [name], last);
				return ARRAY_READS.has(name ?? "") && !handsArray(tokens, at);
			}
			if (["typeof", "compare", "spread"].includes(place)) return true;
			const lead = tokens[ref.start - 1];
			if (isName(lead, "of") || isName(lead, "in")) return true;
			const open = openerBefore(tokens, ref.start);
			const args = isPunct(tokens[open], "(") ? argumentsOf(tokens, open).args : [];
			const index = args.findIndex(([from, to]) => from === ref.start && to === ref.end + 1);
			if (index < 0) return false;
			if (readonly && !ref.wrapped) return true;
			const member = memberDot(tokens, open - 2);
			if (index > 0 || !member) return index === 0 && isName(tokens[open - 1], "expect");
			const callee = `${tokens[open - 3]?.value}.${tokens[open - 1]?.value}`;
			return isName(tokens[open - 1], "each") || PROTOTYPE_READS.has(callee);
		});
	// The list or the object literal the name tokens[at] holds, where one const alone binds it.
	const constant = (at: number): readonly [number, number] | null => {
		const [only, ...others] = holding(at);
		const declared = only === undefined || others.length > 0 ? null : declarator(only.at);
		if (only === undefined || declared?.fixed !== true) return null;
		const [from] = within(...declared.value);
		const list = isPunct(tokens[from], "[");
		const [, last] = declared.value;
		const readonly = list && isName(tokens[last], "const") && isName(tokens[last - 1], "as");
		return kept(only.at, list, readonly) ? declared.value : null;
	};
	// The keys of the object literal tokens[from, to]; null for any other value, and for a literal with
	// a spread or a computed key.
	const literalKeys = (from: number, to: number): string[] | null => {
		const [s, e] = within(from, to);
		if (!isPunct(tokens[s], "{") || argumentsOf(tokens, s).close !== e) return null;
		const keys = argumentsOf(tokens, s).args.map(([start, end]) => {
			const accessor = ["async", "get", "set"].includes(tokens[start]?.value ?? "");
			const plain = isPunct(tokens[start + 1], ":") || isPunct(tokens[start + 1], "(");
			let k = accessor && !plain && end > start + 1 ? start + 1 : start;
			if (isPunct(tokens[k], "*")) k++;
			return tokens[k]?.type === "value" ? (tokens[k]?.value ?? "") : wordAt(tokens, found, k);
		});
		return keys.every((key) => key !== null) ? (keys as string[]) : null;
	};
	// The keys Object.keys, Object.entries or for-in lists of tokens[from, to].
	const listed = (from: number, to: number, owner: number): Spelling => {
		const [s, e] = within(from, to);
		const value = s === e && lone(s) ? constant(s) : ([s, e] as const);
		const keys = value === null ? null : literalKeys(...value);
		if (keys !== null) return { words: keys, named: [], number: false };
		// A key of the owner itself, which one binding holds and no delete takes a key from.
		const same = s === e && lone(s) && lone(owner);
		const [one, ...others] = same ? holding(owner) : [];
		const [there, ...more] = same ? holding(s) : [];
		if (one === undefined || one.at !== there?.at || others.length + more.length > 0) return UNREAD;
		const taken = tokens.some((token, k) => {
			if (!isName(token, tokens[s]?.value ?? "") || !holds(one.block, k)) return false;
			const bracket = isPunct(tokens[k + 1], "[");
			return deleted(tokens, bracket ? argumentsOf(tokens, k + 1).close : k + 2);
		});
		return taken ? UNREAD : NAMELESS;
	};
	const merged = (read: readonly Spelling[]): Spelling => ({
		words: read.every(({ words }) => words !== null)
			? [...new Set(read.flatMap(({ words }) => words ?? []))]
			: null,
		named: read.flatMap(({ named }) => named),
		number: read.every(({ number }) => number),
	});
	const known = new Map<string, Spelling>();
	// What `read` gives for the binding or the list at tokens[at], once for each owner; one that reads
	// itself is one the reader can't read.
	const once = (at: number, owner: number, read: () => Spelling): Spelling => {
		const key = [at, ...(lone(owner) ? holding(owner) : []).map((site) => site.at)].join(" ");
		const before = known.get(key);
		if (before !== undefined) return before;
		known.set(key, UNREAD);
		const spelled = read();
		known.set(key, spelled);
		return spelled;
	};
	// The elements of the list tokens[from, to], or the first of each where the list holds pairs.
	const elements = (from: number, to: number, owner: number, pairs: boolean): Spelling => {
		const [s, e] = within(from, to);
		if (!pairs && isPunct(tokens[s], "[") && argumentsOf(tokens, s).close === e) {
			const { words } = merged(
				argumentsOf(tokens, s).args.map(([start, end]) =>
					isPunct(tokens[start], ".")
						? elements(start + 3, end - 1, owner, false)
						: spelling(start, end - 1, owner),
				),
			);
			return { words, named: [], number: false };
		}
		if (!pairs && s === e && lone(s)) {
			const value = constant(s);
			if (value === null) return UNREAD;
			return once(value[0], owner, () => elements(...value, owner, false));
		}
		const lists = isName(tokens[s], "Object") && !own.has("Object") && isPunct(tokens[s + 3], "(");
		if (!lists || !isName(tokens[s + 2], pairs ? "entries" : "keys")) return UNREAD;
		const { args, close } = argumentsOf(tokens, s + 3);
		const [value] = args;
		if (close !== e || value === undefined) return UNREAD;
		return listed(value[0], value[1] - 1, owner);
	};
	// The first parameter tokens[at] of an arrow an array's method calls with each element, or a test
	// table with each row.
	const parameter = (at: number, owner: number): Spelling => {
		const pairs = isPunct(tokens[at - 1], "[");
		const alone = isPunct(tokens[at + 1], "=") && isPunct(tokens[at + 2], ">");
		const params = alone ? at : pairs ? at - 2 : at - 1;
		const start = isName(tokens[params - 1], "async") ? params - 1 : params;
		const open = openerBefore(tokens, start);
		if (!isPunct(tokens[open], "(")) return UNREAD;
		const { args } = argumentsOf(tokens, open);
		const index = args.findIndex(([from, to]) => from === start && functionAt(tokens, from, to));
		const callee = calleeEnd(tokens, open);
		const member = memberDot(tokens, callee - 1) ? (tokens[callee]?.value ?? "") : "";
		if (index === 0 && ARRAY_CALLBACKS.get(member) === 2) {
			return elements(valueStart(callee - 2), callee - 2, owner, pairs);
		}
		if (index < 1 || pairs || !isPunct(tokens[callee], ")")) return UNREAD;
		const table = matchingOpener(tokens, callee);
		const each = calleeEnd(tokens, table);
		const runner = tokens[chainStart(tokens, each)]?.value ?? "";
		const vitest = sitesOf(runner).every(({ at: site }) => importOf(site)?.source === "vitest");
		const test = ["it", "test", "describe"].includes(runner) && vitest;
		if (!test || !isName(tokens[each], "each") || !memberDot(tokens, each - 1)) return UNREAD;
		const [rows] = argumentsOf(tokens, table).args;
		return rows === undefined ? UNREAD : elements(rows[0], rows[1] - 1, owner, false);
	};
	// What one binding gives its name.
	const given = ({ at, block }: Site, owner: number): Spelling => {
		const lead = tokens[at - 1];
		if (block === null) {
			let k = at + 1;
			while (k < at + 4 && /^[-+*/%&|^<>?]$/.test(tokens[k]?.value ?? "")) k++;
			if (!isPunct(tokens[k], "=")) {
				return [lead, tokens[at + 1]].some((mark) => isPunct(mark, "++") || isPunct(mark, "--"))
					? NUMBER
					: UNREAD;
			}
			// An assignment that stands alone, not a pattern's name with a default.
			const open = openerBefore(tokens, at);
			if (open >= 0 && !isPunct(tokens[open], "(") && !blockAt(tokens, open)) return UNREAD;
			const operator = tokens
				.slice(at + 1, k)
				.map(({ value }) => value)
				.join("");
			const value = spelling(...valueFrom(k + 1), owner);
			if (["", "??", "||", "&&"].includes(operator)) return value;
			return operator !== "+" || value.number ? NUMBER : UNREAD;
		}
		const pairs = isPunct(lead, "[");
		const head = declares(at - 1) ? at - 2 : pairs && declares(at - 2) ? at - 3 : -1;
		if (isPunct(tokens[head], "(")) {
			const close = argumentsOf(tokens, head).close;
			const after = pairs ? argumentsOf(tokens, at - 1).close + 1 : at + 1;
			if (isName(tokens[after], "of")) return elements(after + 1, close - 1, owner, pairs);
			if (isName(tokens[after], "in")) return listed(after + 1, close - 1, owner);
		}
		const declared = declarator(at);
		if (declared !== null) return spelling(...declared.value, owner);
		// A let with no value, whose name is undefined until an assignment.
		const bare = isName(lead, "let") && !isName(tokens[at - 2], "declare");
		return bare ? NAMELESS : parameter(at, owner);
	};
	function spelling(from: number, to: number, owner: number): Spelling {
		const [s, e] = within(from, to);
		const token = tokens[s];
		if (s > e || token === undefined) return UNREAD;
		if (step(tokens, s) === e + 1) {
			if (token.type === "value") return NUMBER;
			if (token.type === "name") {
				const read = holding(s);
				if (read.length === 0) return UNREAD;
				return merged(read.map((site) => once(site.at, owner, () => given(site, owner))));
			}
			const word = wordAt(tokens, found, s);
			if (word === null) return UNREAD;
			return { words: [word], named: INHERITED.has(word) ? [word] : [], number: false };
		}
		if (isName(token, "Symbol") && !own.has("Symbol")) {
			const dot = isPunct(tokens[s + 1], ".");
			if (dot && e === s + 2 && SYMBOLS.has(tokens[e]?.value ?? "")) return NAMELESS;
			const call = dot && isName(tokens[s + 2], "for") ? s + 3 : s + 1;
			if (isPunct(tokens[call], "(") && argumentsOf(tokens, call).close === e) return NAMELESS;
		}
		const level = (marks: readonly string[], start = s): number =>
			topLevel(
				tokens,
				start,
				e + 1,
				({ type, value }) => type !== "string" && marks.includes(value),
			);
		if (level([",", "?", "|", "&", "yield"]) >= 0) return UNREAD;
		if (level(["-", "*", "/", "%", "^", "~", "++", "--"]) >= 0 || isPunct(token, "+"))
			return NUMBER;
		const parts: Spelling[] = [];
		for (let start = s; start <= e; ) {
			const plus = level(["+"], start);
			if (start === s && plus < 0) return UNREAD;
			const end = plus < 0 ? e : plus - 1;
			parts.push(spelling(start, end, owner));
			start = end + 2;
		}
		if (parts.some(({ number }) => number)) return NUMBER;
		let words = [""];
		for (const part of parts) {
			const tails = part.words ?? [];
			words = words.flatMap((word) => tails.map((tail) => `${word}${tail}`));
			if (words.length === 0 || words.length > 256) return UNREAD;
		}
		return { words, named: words.filter((word) => INHERITED.has(word)), number: false };
	}
	const literal = (owner: number): boolean => {
		const braced = isPunct(tokens[owner], "}") && isPunct(tokens[owner + 1], "[");
		const open = braced ? matchingOpener(tokens, owner) : -1;
		const written = objectAt(tokens, open) ? ([open, owner] as const) : null;
		const value = written ?? (lone(owner) ? constant(owner) : null);
		const keys = value === null ? null : literalKeys(...value);
		return keys?.every((key) => !INHERITED.has(key)) === true;
	};
	return { spelling, literal };
}

// Whether the < at tokens[at] opens type arguments rather than compares: its > closes them in the
// same brackets, with nothing between that no type holds. The index of that >; -1 where it compares.
function typeArgumentsAt(tokens: readonly Token[], at: number): number {
	const close = isPunct(tokens[at], "<") ? typeArgumentsEnd(tokens, at) : -1;
	const outer = openerBefore(tokens, at);
	if (close < 0 || openerBefore(tokens, close) !== outer) return -1;
	for (let k = at + 1; k < close; k++) {
		const token = tokens[k];
		if (token?.type !== "punct") continue;
		const next = tokens[k + 1];
		if (["+", "*", "/", "%", "^", "~", "!", "++", "--"].includes(token.value)) return -1;
		if (["&", "|"].some((mark) => isPunct(token, mark) && isPunct(next, mark))) return -1;
		if (token.value === "=" && !isPunct(next, ">")) return -1;
		if (token.value === "-" && endsValue(tokens, k - 1)) return -1;
		if (token.value === ";" && openerBefore(tokens, k) === outer) return -1;
	}
	return close;
}

// Each use of a built-in's prototype that may write it, which hands every object of its kind, the
// loading values among them, a member the reader doesn't see (a Worker's execArgv, a comparison's
// hook): the prototype of a built-in constructor (a capitalised name the file binds nowhere, a
// member of the global object, a class of a Node built-in, or a name a declaration or a pattern of
// the global object binds to any of them), by .prototype or by a string key; __proto__ by either,
// getPrototypeOf's result and a .constructor's prototype, any object's of which may be
// Object.prototype; and a pattern's prototype key of a built-in constructor, or __proto__ key of
// any value, which is followed, as a name a const declaration binds to any of them is. Each is
// reported in every place but a member read that writes nothing at any depth, typeof, a comparison
// that runs no hook, expect with such a matcher, a strict comparison by toBe, includes or indexOf,
// a destructuring, a whole argument of one of PROTOTYPE_READS or setPrototypeOf's second, and a
// declarator's conditional or fallback of it, read whole: written, given to any other call, stored,
// returned, bound by let or var, or a default. A built-in constructor exported is reported too: an
// importer's prototype of it is one.
function prototypeWrites(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): {
	readonly items: readonly Unplaced[];
	readonly classUses: readonly Unplaced[];
	readonly exports: readonly string[];
} {
	const items: Unplaced[] = [];
	const classUses: Unplaced[] = [];
	// The origin of the prototype use being read, which each item it reports carries.
	let origin: ClassOrigin | null = null;
	// The names the file binds anywhere, which are its own, not a built-in's.
	const own = new Set(
		tokens.flatMap((token, k) =>
			token.type === "name" &&
			!memberDot(tokens, k - 1) &&
			!annotation(tokens, k) &&
			(rebinds(tokens, k) || imported(tokens, k))
				? [token.value]
				: [],
		),
	);
	// The module an import clause's name at tokens[at] binds from, and the name that module exports it
	// under: "default" for a default import and "*" for a namespace; null where the reader can't read
	// them.
	const importOf = (at: number): ClassOrigin | null => {
		let k = at + 1;
		while (!isName(tokens[k], FROM)) {
			const token = tokens[k];
			const mark = token?.type === "punct" && [",", "{", "}", "*"].includes(token.value);
			if (token === undefined || (token.type !== "name" && !mark)) return null;
			k++;
		}
		const source = tokens[k + 1]?.type === "string" ? wordAt(tokens, found, k + 1) : null;
		if (source === null) return null;
		if (isName(tokens[at - 1], "as") && isPunct(tokens[at - 2], "*")) return { source, name: "*" };
		if (!isPunct(tokens[openerBefore(tokens, at)], "{")) return { source, name: "default" };
		const name = wordAt(tokens, found, isName(tokens[at - 1], "as") ? at - 2 : at);
		return name === null ? null : { source, name };
	};
	// The module a namespace import binds, by its name.
	const namespaces = new Map<string, string>();
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || !imported(tokens, k)) continue;
		const from = importOf(k);
		if (from?.name === "*") namespaces.set(token.value, from.source);
	}
	// The classes and functions the file declares or binds by a const, which it may export
	// (classExports).
	const declared = new Set(
		tokens.flatMap((token, k) => {
			if (token.type !== "name" || memberDot(tokens, k - 1)) return [];
			if (isName(tokens[k - 1], "class") || isName(tokens[k - 1], "function")) return [token.value];
			if (!isName(tokens[k - 1], "const") || !isPunct(tokens[k + 1], "=")) return [];
			const value = isName(tokens[k + 2], "async") ? k + 3 : k + 2;
			return isName(tokens[value], "class") || isName(tokens[value], "function")
				? [token.value]
				: [];
		}),
	);
	// A prototype of one of those is the file's own. A name a module gives, by an import clause or the
	// pattern of an awaited import, may be bound to a built-in constructor, as a const may be, or be a
	// class of a Node built-in's: a use of its prototype is reported with the import it names
	// (origins), which refs-modules drops where the listed module that import reaches exports a class
	// or a function declaration under that name, which nothing binds again.
	const origins = new Map<string, ClassOrigin | null>();
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || memberDot(tokens, k - 1)) continue;
		const pattern = !isPunct(tokens[k + 1], ":") && rebinds(tokens, k) && importedPattern(k);
		if (!imported(tokens, k) && !pattern) continue;
		const from = pattern ? patternSource(k) : importOf(k);
		if (from !== null && from.name !== "*") {
			const other = origins.get(token.value);
			const same = other === undefined || (other !== null && sameOrigin(other, from));
			origins.set(token.value, same ? from : null);
		}
	}
	// Whether the file binds a name again where another value may take its place: an assignment or an
	// update, a let or a var, a const of a value but a class or a function, a parameter, an arrow's
	// or a catch's, and a name a pattern binds. A type's mention of the name binds nothing.
	const rebound = (name: string): boolean =>
		tokens.some((token, k) => {
			if (!isName(token, name) || memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#")) {
				return false;
			}
			const keyword = tokens[k - 1];
			if (isName(keyword, "class") || isName(keyword, "function") || imported(tokens, k)) {
				return false;
			}
			if (isName(keyword, "let") || isName(keyword, "var")) return true;
			if (isName(keyword, "const")) {
				const value = isName(tokens[k + 3], "function") ? k + 3 : k + 2;
				const made = isName(tokens[value], "class") || isName(tokens[value], "function");
				return !(isPunct(tokens[k + 1], "=") && made);
			}
			if (writtenAt(tokens, k) || typedLater(tokens, k)) return true;
			if (isPunct(tokens[k + 1], "=") && isPunct(tokens[k + 2], ">")) return true;
			const open = openerBefore(tokens, k);
			const alone = [",", ")", "=", ":", "?"].some((mark) => isPunct(tokens[k + 1], mark));
			const spread = isPunct(keyword, ".") && isPunct(tokens[k - 2], ".");
			if (
				isPunct(tokens[open], "(") &&
				(isPunct(keyword, "(") || isPunct(keyword, ",") || spread)
			) {
				const close = argumentsOf(tokens, open).close;
				const arrow = isPunct(tokens[close + 1], "=") && isPunct(tokens[close + 2], ">");
				const body = isPunct(tokens[close + 1], "{") || bodyAfter(tokens, close) >= 0;
				if (alone && !statementHead(tokens, open) && (arrow || body)) return true;
			}
			// A pattern's name stands after a bracket, a comma, a key's colon or a rest's dots.
			const placed = ["{", "[", ",", ":"].some((mark) => isPunct(keyword, mark)) || spread;
			const pattern = isPunct(tokens[open], "{") || isPunct(tokens[open], "[");
			return pattern && placed && rebinds(tokens, k, true) && !importedPattern(k);
		});
	// Whether a name a const pattern binds takes a module's export, as an import clause's does: the
	// pattern's value is an awaited import(…), or an awaited Promise.all of import(…) calls alone.
	function importedPattern(at: number): boolean {
		let outer = -1;
		for (let open = openerBefore(tokens, at); ; open = openerBefore(tokens, open)) {
			const bracket = isPunct(tokens[open], "{") || isPunct(tokens[open], "[");
			if (!bracket || blockAt(tokens, open)) break;
			outer = open;
		}
		if (outer < 0 || !isName(tokens[outer - 1], "const")) return false;
		const equals = typed(tokens, argumentsOf(tokens, outer).close + 1);
		if (!isPunct(tokens[equals], "=") || !isName(tokens[equals + 1], "await")) return false;
		const value = equals + 2;
		const end = valueEnd(tokens, value);
		const loads = (s: number, e: number): boolean =>
			isName(tokens[s], IMPORT) &&
			isPunct(tokens[s + 1], "(") &&
			argumentsOf(tokens, s + 1).close === e - 1;
		if (loads(value, end)) return true;
		const all =
			isName(tokens[value], "Promise") &&
			isPunct(tokens[value + 1], ".") &&
			isName(tokens[value + 2], "all") &&
			isPunct(tokens[value + 3], "(") &&
			isPunct(tokens[value + 4], "[") &&
			argumentsOf(tokens, value + 3).close === end - 1;
		return all && argumentsOf(tokens, value + 4).args.every(([s, e]) => loads(s, e));
	}
	// The module and the export the pattern of an awaited import binds the name at tokens[at] from:
	// an object pattern's key or shorthand, whose value is one import(…) of one literal, alone or as
	// the element of an awaited Promise.all of them at the pattern's own place; null for any other.
	function patternSource(at: number): ClassOrigin | null {
		const open = openerBefore(tokens, at);
		if (!isPunct(tokens[open], "{")) return null;
		const keyed = isPunct(tokens[at - 1], ":");
		const name =
			tokens[keyed ? at - 2 : at]?.type === "punct"
				? null
				: wordAt(tokens, found, keyed ? at - 2 : at);
		const outer = openerBefore(tokens, open);
		const listed = isPunct(tokens[outer], "[") && !blockAt(tokens, outer);
		const pattern = listed ? outer : open;
		if (!isName(tokens[pattern - 1], "const")) return null;
		const equals = typed(tokens, argumentsOf(tokens, pattern).close + 1);
		if (!isPunct(tokens[equals], "=") || !isName(tokens[equals + 1], "await")) return null;
		const value = equals + 2;
		const all = isName(tokens[value], "Promise") && isPunct(tokens[value + 4], "[");
		if (listed !== all) return null;
		const calls = all ? argumentsOf(tokens, value + 4).args : [[value, valueEnd(tokens, value)]];
		const index = listed ? argumentsOf(tokens, outer).args.findIndex(([s]) => s === open) : 0;
		const call = calls[index];
		const literal = call === undefined ? undefined : tokens[call[0] + 2];
		const one = call !== undefined && soleEnd(tokens, call[0] + 2) >= 0;
		const source =
			literal?.type === "string" && one ? wordAt(tokens, found, (call?.[0] ?? 0) + 2) : null;
		return name === null || source === null ? null : { source, name };
	}
	// The import a prototype use's owner, the value that ends at tokens[end], is read as a class of:
	// a name origins holds, or a member of a namespace import, one member deep; null for any other.
	const originOf = (end: number): ClassOrigin | null => {
		const name = tokens[end];
		if (name?.type !== "name" || isPunct(tokens[end - 1], "#")) return null;
		if (memberDot(tokens, end - 1)) {
			const root = tokens[end - 2];
			if (root?.type !== "name" || memberDot(tokens, end - 3)) return null;
			const source = namespaces.get(root.value);
			return source === undefined || rebound(root.value) ? null : { source, name: name.value };
		}
		return rebound(name.value) ? null : (origins.get(name.value) ?? null);
	};
	// Whether the value that ends at tokens[end] is a class or a function the file declares, by its
	// name, which the file binds no other way.
	const ownClass = (end: number): boolean => {
		const name = tokens[end];
		if (name?.type !== "name" || isPunct(tokens[end - 1], "#")) return false;
		if (memberDot(tokens, end - 1)) return false;
		return declared.has(name.value) && !rebound(name.value);
	};
	// The names a declaration binds to a built-in constructor of the global object's; a destructuring
	// of that object is refused as the global object's reader refuses it.
	const constructors = new Set<string>();
	// Whether the value that ends at tokens[end] is a built-in constructor: a capitalised name the
	// file binds nowhere, a name bound to one, or a capitalised member of the global object.
	const builtin = (end: number): boolean => {
		const name = tokens[end];
		if (isPunct(name, "]")) {
			// The global object's member by a plain string or template key: globalThis["Object"].
			const open = matchingOpener(tokens, end);
			const at = ownerOf(open - 1);
			const owner = tokens[at];
			const key = step(tokens, open + 1) === end ? wordAt(tokens, found, open + 1) : null;
			const global =
				owner?.type === "name" && GLOBAL_OBJECTS.has(owner.value) && !own.has(owner.value);
			return global && key !== null && /^[A-Z]/.test(key) && !memberDot(tokens, at - 1);
		}
		if (name?.type !== "name") return false;
		if (memberDot(tokens, end - 1)) {
			const at = ownerOf(end - 2);
			const owner = tokens[at];
			const global =
				owner?.type === "name" && GLOBAL_OBJECTS.has(owner.value) && !own.has(owner.value);
			return global && /^[A-Z]/.test(name.value) && !memberDot(tokens, at - 1);
		}
		if (constructors.has(name.value)) return true;
		return /^[A-Z]/.test(name.value) && !own.has(name.value);
	};
	const within = (from: number, to: number): [number, number] => valueWithin(tokens, from, to);
	const ownerOf = (at: number): number => ownerEnd(tokens, at);
	for (let size = -1; size !== constructors.size; ) {
		size = constructors.size;
		for (const [k, token] of tokens.entries()) {
			const declared = isPunct(token, "=") ? declaredTarget(tokens, k) : null;
			if (declared === null || declared.pattern) continue;
			const [from, to] = within(k + 1, valueEnd(tokens, k + 1) - 1);
			const keyed = isPunct(tokens[to], "]") && matchingOpener(tokens, to) === from + 1;
			const plain = to === from || (to === from + 2 && isPunct(tokens[from + 1], ".")) || keyed;
			if (plain && builtin(to) && tokens[declared.at]?.type === "name") {
				constructors.add(tokens[declared.at]?.value ?? "");
			}
		}
	}
	// The last token of the member chain from the member at tokens[at] on of the value that starts at
	// tokens[start], past calls, brackets and the parentheses and casts around a part of it; a keyed
	// member's from its bracket's end.
	const chainEnd = (start: number, at: number): number => {
		let from = start;
		let k = isPunct(tokens[at], "[") ? argumentsOf(tokens, at).close : at;
		for (;;) {
			const part = unwrapped(tokens, from, k, names);
			const next = part.end + 1;
			if (isPunct(tokens[next], ".") && tokens[next + 1]?.type === "name") k = next + 1;
			else if (isPunct(tokens[next], "[") || isPunct(tokens[next], "(")) {
				k = argumentsOf(tokens, next).close;
			} else return k;
			from = part.start;
		}
	};
	// The first token of the value that ends at tokens[end]: a member chain past calls and brackets.
	const valueStart = (end: number): number => {
		let k = end;
		for (;;) {
			if (isPunct(tokens[k], ")") || isPunct(tokens[k], "]")) {
				k = matchingOpener(tokens, k);
				if (k > 0 && endsValue(tokens, k - 1)) k--;
				else return k;
			} else if (tokens[k]?.type === "name" && memberDot(tokens, k - 1)) k -= 2;
			else return k;
		}
	};
	const keys = memberKeys(text, tokens, found, names, own, importOf, valueStart);
	// The classes of Node's built-ins (net's Socket, child_process's ChildProcess), whose prototype
	// each socket, stream, child or thread the process makes takes: a capitalised member of one that a
	// whole module's name or load reads, at its token, and the names an import clause, a pattern or a
	// declaration binds one to.
	let nodeClasses: { readonly at: Set<number>; readonly names: Set<string> } | null = null;
	const nodeClass = (end: number): boolean => {
		if (nodeClasses === null) {
			const classes = { at: new Set<number>(), names: new Set<string>() };
			nodeClasses = classes;
			for (const use of builtinUses(tokens, found)) {
				if (!/^[A-Z]/.test(use.member ?? "")) continue;
				const renamed = isName(tokens[use.at + 1], "as") || isPunct(tokens[use.at + 1], ":");
				const name = tokens[renamed ? use.at + 2 : use.at];
				if (memberDot(tokens, use.at - 1)) classes.at.add(use.at);
				else if (name?.type === "name") classes.names.add(name.value);
			}
			for (let size = -1; size !== classes.names.size; ) {
				size = classes.names.size;
				for (const k of tokens.keys()) {
					const declared = isPunct(tokens[k], "=") ? declaredTarget(tokens, k) : null;
					const name = declared === null || declared.pattern ? undefined : tokens[declared.at];
					if (name?.type !== "name") continue;
					const [from, to] = within(k + 1, valueEnd(tokens, k + 1) - 1);
					if (valueStart(to) === from && nodeClass(to)) classes.names.add(name.value);
				}
			}
		}
		const token = tokens[end];
		if (nodeClasses.at.has(end)) return true;
		const member = memberDot(tokens, end - 1) || isPunct(tokens[end - 1], "#");
		return token?.type === "name" && !member && nodeClasses.names.has(token.value);
	};
	// Whether the value that ends at tokens[end] is a built-in constructor: one of the global
	// constructors by its name, a name bound to one, a capitalised member of the global object, or a
	// class of a Node built-in.
	const constructorValue = (end: number): boolean => {
		if (nodeClass(end)) return true;
		const name = tokens[end];
		if (isPunct(name, "]") || memberDot(tokens, end - 1)) return builtin(end);
		if (name?.type !== "name") return false;
		const global = GLOBAL_CONSTRUCTORS.has(name.value) && !own.has(name.value);
		return global || constructors.has(name.value);
	};
	// The places tokens[from, to] gives its value from, each as its first token and its last and
	// whether an object or array literal stores it: the value past parentheses, casts and non-null
	// assertions; a comma group's last place; an assignment's value; a conditional's branches; either
	// side of a fallback; and an object literal's values, shorthands and spreads and an array
	// literal's elements and spreads, each read the same way. A function is no place, and neither is a
	// call's or any other operator's result.
	const places = (
		from: number,
		to: number,
		stored = false,
		out: [number, number, boolean][] = [],
	): [number, number, boolean][] => {
		const [s, e] = within(from, to);
		if (s > e) return out;
		const level = (takes: (token: Token, at: number) => boolean, start = s): number =>
			topLevel(tokens, start, e + 1, takes);
		let comma = -1;
		for (let at = level((token) => isPunct(token, ",")); at >= 0; ) {
			comma = at;
			at = level((token) => isPunct(token, ","), at + 1);
		}
		if (comma >= 0) return places(comma + 1, e, stored, out);
		if (level((token, at) => isPunct(token, "=") && isPunct(tokens[at + 1], ">")) >= 0) return out;
		const assigned = level((_, at) => assignment(at));
		if (assigned >= 0) return places(assigned + 1, e, stored, out);
		const branched = level((token, at) => conditional(tokens, token, at));
		if (branched >= 0) {
			const colon = colonOf(tokens, branched, e + 1);
			if (colon < 0) return out;
			places(branched + 1, colon - 1, stored, out);
			return places(colon + 1, e, stored, out);
		}
		const fallback = level((token, at) =>
			["?", "|", "&"].some((mark) => isPunct(token, mark) && isPunct(tokens[at + 1], mark)),
		);
		if (fallback >= 0) {
			places(s, fallback - 1, stored, out);
			return places(fallback + 2, e, stored, out);
		}
		const literal = isPunct(tokens[s], "{") || isPunct(tokens[s], "[");
		if (literal && argumentsOf(tokens, s).close === e) {
			for (const [m0, m1] of argumentsOf(tokens, s).args) {
				const spread = isPunct(tokens[m0], ".") && isPunct(tokens[m0 + 2], ".");
				const key = isPunct(tokens[m0], "[") ? argumentsOf(tokens, m0).close : m0;
				if (spread) places(m0 + 3, m1 - 1, true, out);
				else if (isPunct(tokens[s], "[")) places(m0, m1 - 1, true, out);
				else if (isPunct(tokens[key + 1], ":")) places(key + 2, m1 - 1, true, out);
				else if (m1 === m0 + 1) places(m0, m0, true, out);
			}
			return out;
		}
		out.push([s, e, stored]);
		return out;
	};
	// Whether tokens[at] is an assignment's =, a compound one's too, and no comparison's or arrow's.
	function assignment(at: number): boolean {
		if (!isPunct(tokens[at], "=") || isPunct(tokens[at + 1], "=") || isPunct(tokens[at + 1], ">")) {
			return false;
		}
		return !["=", "!", "<", ">"].some((mark) => isPunct(tokens[at - 1], mark));
	}
	// The names that may hold a built-in constructor: a declaration's or an assignment's target whose
	// value holds one at a place (places), as a name that holds one, a member of such a name, or a
	// constructor (builtin) by its name or as the global object's member; a pattern's names where a
	// literal stores it or a name holds it, not where the value is the constructor, whose members are
	// its own; the name whose member an assignment writes.
	const holders = new Set<string>();
	const memberOf = (s: number, e: number): boolean => {
		let k = s;
		while (k < e) {
			if (isPunct(tokens[k + 1], ".") && tokens[k + 2]?.type === "name") k += 2;
			else if (isPunct(tokens[k + 1], "[")) k = argumentsOf(tokens, k + 1).close;
			else return false;
		}
		return k === e && !memberDot(tokens, s - 1);
	};
	const holding = (from: number, to: number, pattern: boolean): boolean =>
		places(from, to).some(([s, e, stored]) => {
			if (memberOf(s, e) && holders.has(tokens[s]?.value ?? "")) return true;
			if (nodeClass(e) && valueStart(e) === s && (stored || !pattern)) return true;
			return builtin(e) && valueStart(e) === s && (stored || !pattern);
		});
	const patternNames = (open: number): string[] =>
		tokens
			.slice(open + 1, argumentsOf(tokens, open).close)
			.flatMap((token, k) =>
				token.type === "name" && rebinds(tokens, open + 1 + k) && !memberDot(tokens, open + k)
					? [token.value]
					: [],
			);
	// The names an export binds, each with the first place that binds it, and the = of each value
	// export = or an assignment hands module.exports or exports.
	const exportedAt = new Map<string, number>();
	const handed = new Set<number>();
	for (let size = -1; size !== holders.size; ) {
		size = holders.size;
		for (const k of tokens.keys()) {
			if (!assignment(k)) continue;
			const end = valueEnd(tokens, k + 1) - 1;
			const declaration = declaredTarget(tokens, k);
			if (declaration !== null) {
				const { at, pattern, exported } = declaration;
				const bound = pattern
					? patternNames(matchingOpener(tokens, at))
					: [tokens[at]?.value ?? ""];
				if (exported) for (const name of bound) if (!exportedAt.has(name)) exportedAt.set(name, at);
				if (holding(k + 1, end, pattern)) for (const name of bound) holders.add(name);
				continue;
			}
			if (isName(tokens[k - 1], "export")) {
				if (holding(k + 1, end, false)) handed.add(k);
				continue;
			}
			let last = k - 1;
			while (["?", "|", "&", "+", "-", "*", "/", "%", "^"].some((m) => isPunct(tokens[last], m))) {
				last--;
			}
			const open =
				isPunct(tokens[last], "}") || isPunct(tokens[last], "]")
					? matchingOpener(tokens, last)
					: -1;
			const member = isPunct(tokens[last], "]") && open > 0 && endsValue(tokens, open - 1);
			if (open >= 0 && !member) {
				if (holding(k + 1, end, true)) for (const name of patternNames(open)) holders.add(name);
				continue;
			}
			const root = tokens[valueStart(last)];
			if (root?.type !== "name" || isName(tokens[valueStart(last) - 1], "type")) continue;
			if (!holding(k + 1, end, false)) continue;
			holders.add(root.value);
			if (root.value === "module" || root.value === "exports") handed.add(k);
		}
	}
	// A built-in constructor an export hands on, which an importer's prototype of the name, or of a
	// member of it, is: a name that holds one where the file exports it (a declaration, a clause, an
	// export default of it), and a value that holds one that export default, export =, module.exports
	// or exports takes.
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name" || memberDot(tokens, k - 1)) continue;
		const typeOnly = isName(tokens[openerBefore(tokens, k) - 1], "type");
		const clause = exportClause(tokens, k) && !typeOnly && !isName(tokens[k - 1], "as");
		if ((clause || exportedName(tokens, k)) && !exportedAt.has(token.value)) {
			exportedAt.set(token.value, k);
		}
		if (!isName(token, "default") || !isName(tokens[k - 1], "export")) continue;
		const lead = isName(tokens[k + 1], "async") ? k + 2 : k + 1;
		if (isName(tokens[lead], "class") || isName(tokens[lead], "function")) continue;
		if (holding(k + 1, valueEnd(tokens, k + 1) - 1, false)) report("default", k);
	}
	for (const [name, at] of exportedAt) if (holders.has(name)) report(name, at);
	// A Node built-in's class an export clause hands on by the name the file binds it to.
	for (const [name, at] of exportedAt) if (!holders.has(name) && nodeClass(at)) report(name, at);
	for (const at of handed) report("exports", at);
	// The last token of the value a declared or assigned pattern holding tokens[at] at its top level
	// takes, past the parentheses and casts around it; -1 for any other pattern.
	const patternValue = (at: number): number => {
		const open = openerBefore(tokens, at);
		if (!isPunct(tokens[open], "{")) return -1;
		const equals = typed(tokens, argumentsOf(tokens, open).close + 1);
		if (!isPunct(tokens[equals], "=")) return -1;
		return within(equals + 1, valueEnd(tokens, equals + 1) - 1)[1];
	};
	// The names a const declaration or a pattern binds to a prototype, each with the blocks it holds in,
	// and the origin of the import whose class's prototype it is, kept only while every binding of the
	// name has the same one.
	const followed = new Map<string, Block[]>();
	const followedOrigins = new Map<string, ClassOrigin | null>();
	const follow = (name: string, at: number): void => {
		const blocks = followed.get(name) ?? [];
		const block = blockOf(tokens, at);
		if (!blocks.some(({ start }) => start === block.start)) followed.set(name, [...blocks, block]);
		const other = followedOrigins.get(name);
		const same =
			other === undefined || (other !== null && origin !== null && sameOrigin(other, origin));
		followedOrigins.set(name, same ? origin : null);
	};
	const check = (call: string, at: number, start: number, end: number): void => {
		const read = readAt(tokens, found, names, start, end, false);
		const { start: s, end: e } = read.ref;
		if (read.place === "member") {
			const close = isPunct(tokens[read.at], "[") ? argumentsOf(tokens, read.at).close : -1;
			const spelled = close < 0 ? null : keys.spelling(read.at + 1, close - 1, -1).words;
			const words = spelled ?? [read.name ?? ""];
			const defines = words.some((word) => ACCESSOR_SETTERS.has(word));
			if (defines || memberWritten(tokens, chainEnd(s, read.at))) report(call, at);
			return;
		}
		if (["typeof", "compare", "expect"].includes(read.place)) return;
		if (read.place === "alias" && read.name !== null) {
			follow(read.name, read.at);
			return;
		}
		if (destructured(tokens, s, e) || comparedIn(tokens, s, e)) return;
		// setPrototypeOf's second argument, which it reads into its first.
		const parent = openerBefore(tokens, s);
		const prototypeOf =
			isName(tokens[parent - 1], "setPrototypeOf") &&
			memberDot(tokens, parent - 2) &&
			argumentsOf(tokens, parent).args[1]?.[0] === s &&
			argumentsOf(tokens, parent).args[1]?.[1] === e + 1;
		if (prototypeOf) return;
		const operand = declaredOperand(tokens, s, e);
		if (operand !== null) {
			check(call, at, ...operand);
			return;
		}
		const open = openerBefore(tokens, s);
		const whole =
			isPunct(tokens[open], "(") &&
			argumentsOf(tokens, open).args.some(([from, to]) => from === s && to === e + 1);
		if (!whole || !PROTOTYPE_READS.has(helperCall(tokens, open))) report(call, at);
	};
	// The member dot at tokens[at], which a blank or a comment after ?. leaves before the bracket it
	// reads by.
	const dotAt = (at: number): boolean => memberDot(tokens, at);
	// The first token of the member chain that ends at tokens[last], past its calls, brackets, type
	// arguments, non-null assertions, private names and braces, and whether it holds a call.
	const chainOf = (last: number): { readonly start: number; readonly called: boolean } => {
		let called = false;
		for (let k = last; ; ) {
			if (isPunct(tokens[k], "!")) k--;
			else if (isPunct(tokens[k], "}")) return { start: matchingOpener(tokens, k), called };
			else if (isPunct(tokens[k], ")") || isPunct(tokens[k], "]")) {
				const open = matchingOpener(tokens, k);
				const call = isPunct(tokens[k], ")");
				const before = call ? calleeEnd(tokens, open) : open - 1;
				const owner = dotAt(before) ? before - 1 : before;
				if (open < 1 || !endsValue(tokens, owner)) return { start: open, called };
				called ||= call;
				k = owner;
			} else {
				const at = isPunct(tokens[k - 1], "#") ? k - 1 : k;
				if (tokens[k]?.type !== "name" || !dotAt(at - 1)) return { start: at, called };
				k = at - 2;
			}
		}
	};
	// How the value tokens[first, last] is used where it stands, through the parentheses, casts and
	// fallbacks that give it: called or constructed; written, by a member of it assigned, updated or
	// deleted, by call, apply or bind, as a template's tag, or as the first argument of one of
	// MEMBER_SETTERS; or null for any other use.
	const usedInPlace = (
		first: number,
		last: number,
		fresh: boolean,
	): "called" | "written" | null => {
		const template = (at: number): boolean =>
			tokens[at]?.type === "string" && text[tokens[at]?.start ?? 0] === "`";
		const past = (at: number): number =>
			dotAt(at) && tokens[at + 1]?.type !== "name" ? at + 1 : at;
		// The ( of the call, or the template, of the value that ends before tokens[at]; -1 for none.
		const taken = (at: number): number => {
			const after = past(at);
			const types = typeArgumentsAt(tokens, after);
			const next = types < 0 ? after : types + 1;
			return isPunct(tokens[next], "(") || template(next) ? next : -1;
		};
		const applies = (name: string | null): boolean =>
			["call", "apply", "bind"].includes(name ?? "");
		// Whether tokens[at] stands in the type of a declared name: const a: { b: T[K]["c"] } = b.
		const inType = (at: number): boolean => {
			for (let k = at; k >= 0 && !blockAt(tokens, k); k = openerBefore(tokens, k)) {
				if (annotation(tokens, k) && !isPunct(tokens[k - 2], ")")) return true;
			}
			return false;
		};
		for (let start = first, end = last; ; ) {
			while (isPunct(tokens[end + 1], "!") && !isPunct(tokens[end + 2], "=")) end++;
			const call = taken(end + 1);
			if (call >= 0) return isPunct(tokens[call], "(") ? "called" : "written";
			const at = past(end + 1);
			const dot = isPunct(tokens[at], ".") && tokens[at + 1]?.type === "name";
			const member = dot ? at + 1 : isPunct(tokens[at], "[") ? argumentsOf(tokens, at).close : -1;
			if (member >= 0) {
				const plain = dot || step(tokens, at + 1) === member;
				const again =
					isPunct(tokens[member + 1], ".") && applies(wordAt(tokens, found, member + 2));
				if (plain && applies(wordAt(tokens, found, at + 1)) && (again || taken(member + 1) >= 0)) {
					return "written";
				}
				const { end: e } = unwrapped(tokens, start, member, names);
				const written = !inType(start) && memberWritten(tokens, e);
				return written || deleted(tokens, member) ? "written" : null;
			}
			if (isName(tokens[start - 1], "new") && (start !== first || fresh)) return "called";
			if (isName(tokens[start - 1], "extends") && classHead(tokens, start - 1)) return "called";
			const open = openerBefore(tokens, start);
			if (!isPunct(tokens[open], "(")) return null;
			const { args, close } = argumentsOf(tokens, open);
			const gives = (from: number, to: number): boolean => {
				if (places(from, to).some(([, e, stored]) => !stored && e === last)) return true;
				// x ??= y, ||= and &&=, whose value may be x's.
				const equals = topLevel(tokens, from, to + 1, (_, k) => assignment(k));
				const mark = tokens[equals - 1]?.value ?? "";
				const logical = ["?", "|", "&"].includes(mark) && isPunct(tokens[equals - 2], mark);
				return logical && within(from, equals - 3)[1] === last;
			};
			const before = calleeEnd(tokens, open);
			const callee = dotAt(before) ? before - 1 : before;
			if (endsValue(tokens, callee)) {
				const key = isPunct(tokens[callee], "]") ? callee - 1 : callee;
				const setter = `${tokens[key - 2]?.value}.${wordAt(tokens, found, key)}`;
				const [given] = args;
				if (!MEMBER_SETTERS.has(setter) || given === undefined) return null;
				return gives(given[0], given[1] - 1) ? "written" : null;
			}
			if (!gives(open + 1, close - 1)) return null;
			[start, end] = [open, close];
		}
	};
	// Whether tokens[open, close] is a method's computed name after a modifier or another member's }:
	// async [name]() {}.
	const methodName = (open: number, close: number): boolean => {
		const lead = tokens[open - 1]?.value ?? "";
		const outer = openerBefore(tokens, open);
		if (!isPunct(tokens[outer], "{") || blockAt(tokens, outer)) return false;
		if (!MODIFIERS.has(lead) && !["async", "get", "set", "}"].includes(lead)) return false;
		const params = isPunct(tokens[close + 1], "(") ? argumentsOf(tokens, close + 1).close : -1;
		const body = isPunct(tokens[params + 1], "{") || bodyAfter(tokens, params) >= 0;
		return params >= 0 && (body || lead === "abstract");
	};
	// Whether the member of tokens[owner] whose key is tokens[key] is read only where the owner holds
	// it: Object.hasOwn(owner, key) && owner[key], past a !, an await or parentheses.
	const guarded = (owner: number, key: number, close: number): boolean => {
		let k = owner - 1;
		while (
			isPunct(tokens[k], "!") ||
			isName(tokens[k], "await") ||
			(isPunct(tokens[k], "(") && !endsValue(tokens, k - 1))
		) {
			k--;
		}
		const both = isPunct(tokens[k], "&") && isPunct(tokens[k - 1], "&") && close === key + 1;
		const open = both && isPunct(tokens[k - 2], ")") ? matchingOpener(tokens, k - 2) : -1;
		const [value, name, ...others] = open < 0 ? [] : argumentsOf(tokens, open).args;
		if (value === undefined || name === undefined || others.length > 0) return false;
		const same = (at: number, [from, to]: readonly [number, number]): boolean =>
			to === from + 1 &&
			tokens[at]?.type === "name" &&
			isName(tokens[from], tokens[at]?.value ?? "");
		const callee = `${tokens[open - 3]?.value}.${tokens[open - 1]?.value}`;
		// Nothing before the call takes its answer: a !, a comparison.
		const lead = tokens[open - 4];
		const alone =
			["(", "{", "}", ";", "&"].some((mark) => isPunct(lead, mark)) || isName(lead, "return");
		return (
			callee === "Object.hasOwn" &&
			alone &&
			!own.has("Object") &&
			same(owner, value) &&
			same(key, name)
		);
	};
	// A member by a computed key. One whose key spells a name of INHERITED is read as that member; one
	// whose key may be any, or one the reader can't read, is reported where it is used in place, but
	// for a call of an object literal's member (literal) or of one its owner is shown to hold.
	const computedMember = (open: number, close: number, last: number): void => {
		const owner = ownerOf(last);
		const { words, named } = keys.spelling(open + 1, close - 1, owner);
		const { start, called } = chainOf(last);
		for (const name of new Set(named)) {
			if (name === "constructor") {
				if (!constructorRead(tokens, close, start)) report(name, open);
				continue;
			}
			const foreign = name === "prototype" && !builtin(last);
			if (foreign && ownClass(last)) continue;
			origin = foreign ? originOf(last) : null;
			check(name, open, start, close);
			origin = null;
		}
		if (words?.every((word) => !INHERITED.has(word) || named.includes(word)) === true) return;
		const use = usedInPlace(start, close, !called);
		if (use === null || methodName(open, close)) return;
		const held = keys.literal(owner) || guarded(last, open + 1, close);
		if (use !== "called" || !held) report("[computed]", open);
	};
	// The key tokens[at] starts of a declared or assigned pattern, a string or a computed one, that
	// spells a name of INHERITED, read as the plain key is; tokens[value] is what it binds.
	const patternRead = (at: number, value: number, named: readonly string[]): void => {
		const open = openerBefore(tokens, at);
		if (named.length === 0 || !isPunct(tokens[open], "{")) return;
		const pattern = patternStart(tokens, open);
		if (pattern < 0) return;
		for (const name of new Set(named)) {
			if (name === "constructor") {
				report(name, at);
				continue;
			}
			const taken = patternValue(at);
			const foreign = name === "prototype" && taken >= 0 && !builtin(taken);
			if (foreign && ownClass(taken)) continue;
			origin = foreign ? originOf(taken) : null;
			if (tokens[value]?.type === "name") follow(tokens[value]?.value ?? "", pattern);
			origin = null;
		}
	};
	for (const [k, token] of tokens.entries()) {
		if (annotation(tokens, k)) continue;
		const dotted =
			token.type === "name" && isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".");
		// A string key in brackets after a value: x["prototype"], x[`__proto__`].
		const close = step(tokens, k);
		const bracket =
			token.type === "string" &&
			isPunct(tokens[k - 1], "[") &&
			memberBracket(tokens, k - 1, true) &&
			isPunct(tokens[close], "]");
		const word = dotted ? token.value : bracket ? wordAt(tokens, found, k) : null;
		const owned = isName(tokens[k - 2], "constructor") && memberDot(tokens, k - 3);
		if (
			(word === "prototype" && (builtin(k - 2) || owned || !ownClass(k - 2))) ||
			word === "__proto__"
		) {
			const foreign = word === "prototype" && !builtin(k - 2) && !owned;
			origin = foreign ? originOf(k - 2) : null;
			check(word, k, valueStart(k - 2), bracket ? close : k);
			origin = null;
			continue;
		}
		// A keyed call's key that reads a prototype, or a constructor's member it can't read.
		if (isPunct(tokens[k - 1], ",") || isPunct(tokens[k - 1], "(")) keyedPrototype(k);
		// A built-in constructor's member by a computed key, which may be its prototype, and the same
		// key of a pattern whose value is one.
		if (isPunct(token, "[") && !isPunct(tokens[k + 1], "]")) {
			const end = argumentsOf(tokens, k).close;
			const plainKey =
				end === step(tokens, k + 1) &&
				tokens[k + 1]?.type === "string" &&
				wordAt(tokens, found, k + 1) !== null;
			const member = memberBracket(tokens, k, true);
			const owner = member ? ownerOf(k - 1) : -1;
			if (!plainKey && owner >= 0 && constructorValue(owner)) {
				check("[computed]", owner, valueStart(end), end);
			} else if (dotAt(k - 1)) computedMember(k, end, k - 2);
			else if (!plainKey && member) computedMember(k, end, k - 1);
			const keyed = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
			const pattern = keyed && !isPunct(tokens[k + 2], ":") && isPunct(tokens[end + 1], ":");
			if (!plainKey && pattern && tokens[end + 2]?.type === "name") {
				const value = patternValue(k);
				if (value >= 0 && constructorValue(value)) {
					follow(tokens[end + 2]?.value ?? "", openerBefore(tokens, k));
				}
			}
			if (pattern) patternRead(k, end + 2, keys.spelling(k + 1, end - 1, -1).named);
		}
		const entry = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
		if (token.type === "string" && entry && isPunct(tokens[close], ":")) {
			patternRead(k, close + 1, keys.spelling(k, k, -1).named);
		}
		if (token.type !== "name") continue;
		// A member call, not a proxy handler's method of that name.
		if (dotted && PROTOTYPE_CALLS.has(token.value) && isPunct(tokens[k + 1], "(")) {
			check(token.value, k, chainStart(tokens, k), argumentsOf(tokens, k + 1).close);
		}
		// A pattern's key: const { prototype } = Object, ({ __proto__: p } = value). A prototype key's
		// value is read as .prototype is, wherever it isn't the file's own class.
		const key = token.value === "prototype" || token.value === "__proto__";
		if (key && !dotted && memberName(tokens, found, k) === token.value) {
			const value = patternValue(k);
			const ownerOwn = value >= 0 && ownClass(value) && !builtin(value);
			if (token.value === "__proto__" || !ownerOwn) {
				const renamed = isPunct(tokens[k + 1], ":") && tokens[k + 2]?.type === "name";
				const foreign = token.value === "prototype" && value >= 0 && !builtin(value);
				origin = foreign ? originOf(value) : null;
				const pattern = patternStart(tokens, openerBefore(tokens, k));
				follow(tokens[renamed ? k + 2 : k]?.value ?? "", pattern);
				origin = null;
			}
		}
	}
	// The keyed calls that read a key of the object they are given first: Reflect.get's value of a
	// prototype key is that prototype, read as .prototype is; a descriptor of one hands it on, as do
	// all the descriptors of a built-in constructor and a key of one the reader can't read.
	function keyedPrototype(at: number): void {
		const open = openerBefore(tokens, at);
		if (!isPunct(tokens[open], "(")) return;
		const callee = `${tokens[open - 3]?.value}.${tokens[open - 1]?.value}`;
		if (!DESCRIBED.has(callee) && callee !== "Object.getOwnPropertyDescriptors") return;
		const { args, close } = argumentsOf(tokens, open);
		const [first, second] = args;
		if (first === undefined || !memberDot(tokens, open - 2)) return;
		const owner = within(first[0], first[1] - 1)[1];
		const builtinOwner = builtin(owner) || nodeClass(owner);
		if (callee === "Object.getOwnPropertyDescriptors" && first[0] === at && builtinOwner) {
			report(callee, at);
			return;
		}
		if (second === undefined || second[0] !== at || !DESCRIBED.has(callee)) return;
		const plain = second[1] === step(tokens, at) && tokens[at]?.type === "string";
		const { words, named } = keys.spelling(at, second[1] - 1, owner);
		if (builtinOwner && !(plain && words !== null)) {
			report(callee, at);
			return;
		}
		let start = chainStart(tokens, open - 1);
		for (const key of new Set(named)) {
			if (key === "prototype" && ownClass(owner) && !builtin(owner)) continue;
			origin = key === "prototype" && !builtin(owner) ? originOf(owner) : null;
			if (callee !== "Reflect.get") report(callee, at);
			else if (key !== "constructor") check(key, at, start, close);
			else if (!constructorRead(tokens, close, start)) report(key, at);
			origin = null;
		}
		if (words?.every((word) => !INHERITED.has(word) || named.includes(word)) === true) return;
		// A key the reader can't read: the value it gives, or its descriptor's, used in place.
		let value = close;
		if (callee !== "Reflect.get") {
			({ start, end: value } = unwrapped(tokens, start, close, names));
			const held = ["value", "get"].includes(tokens[value + 2]?.value ?? "");
			if (!isPunct(tokens[value + 1], ".") || !held) return;
			value += 2;
		}
		if (usedInPlace(start, value, false) !== null) report(callee, at);
	}
	// Each use of a followed name, until no more names are bound.
	const seen = new Set<number>();
	for (let size = -1; size !== seen.size; ) {
		size = seen.size;
		for (const [k, token] of tokens.entries()) {
			const blocks = token.type === "name" ? followed.get(token.value) : undefined;
			if (blocks === undefined || seen.has(k) || memberDot(tokens, k - 1)) continue;
			if (!blocks.some((block) => block.start <= k && k <= block.end)) continue;
			if (rebinds(tokens, k) || keyed(tokens, k) || imported(tokens, k)) continue;
			seen.add(k);
			origin = followedOrigins.get(token.value) ?? null;
			check("prototype", k, k, k);
			origin = null;
		}
	}
	return { items, classUses, exports: classExports() };

	function report(call: string, at: number): void {
		const item = { call, why: "unread" as const, tokens: useText(text, tokens, at) };
		if (origin === null) items.push(item);
		else classUses.push({ ...item, origin });
	}
	// The names the file exports a class or a function it declares under (declared), which it binds no
	// other way: export class or function, export default of one or of its name, and an export
	// clause's name for one; "default" for the default export.
	function classExports(): string[] {
		const names = new Set<string>();
		// A class or a function the file declares at its own level.
		const top = new Set(
			tokens.flatMap((token, k) => {
				if (token.type !== "name" || openerBefore(tokens, k) >= 0) return [];
				const lead = tokens[k - 1];
				const made = isName(lead, "class") || isName(lead, "function") || isName(lead, "const");
				return made && declared.has(token.value) ? [token.value] : [];
			}),
		);
		const own = (name: string): boolean => top.has(name) && !rebound(name);
		for (const [k, token] of tokens.entries()) {
			if (token.type !== "name" || memberDot(tokens, k - 1)) continue;
			let lead = k - 1;
			if (["class", "function"].some((word) => isName(tokens[lead], word))) {
				lead--;
				while (["async", "abstract"].some((word) => isName(tokens[lead], word))) lead--;
			} else if (isName(tokens[lead], "const")) lead--;
			else lead = -1;
			const head = tokens[lead];
			if (isName(head, "export") && own(token.value)) names.add(token.value);
			if (isName(head, "default") && isName(tokens[lead - 1], "export") && own(token.value)) {
				names.add("default");
			}
			// export default class {} and export default function () {}, which bind no name.
			const anonymous = isPunct(tokens[k + 1], "{") || isPunct(tokens[k + 1], "(");
			if (["class", "function"].includes(token.value) && anonymous) {
				let back = k - 1;
				while (isName(tokens[back], "async") || isName(tokens[back], "abstract")) back--;
				if (isName(tokens[back], "default") && isName(tokens[back - 1], "export"))
					names.add("default");
			}
			const whole = isName(tokens[k - 1], "default") && isName(tokens[k - 2], "export");
			if (whole && valueEnd(tokens, k) === k + 1 && own(token.value)) names.add("default");
			const typeOnly = isName(tokens[openerBefore(tokens, k) - 1], "type");
			const local = exportClause(tokens, k) && !typeOnly && !isName(tokens[k - 1], "as");
			if (local && own(token.value)) {
				const as = isName(tokens[k + 1], "as");
				names.add(as ? (wordAt(tokens, found, k + 2) ?? "") : token.value);
			}
		}
		return [...names];
	}
}

// The literals of a child's placed script, tokens[range]: those of the URL it is made from, in place
// or through the one const declaration placedScript reads.
function scriptUrls(tokens: readonly Token[], range: readonly [number, number]): number[] {
	const made = (start: number, end: number): number[] =>
		urlShape(tokens, start, end)?.literals.map(({ at }) => at) ?? [];
	const direct = made(range[0], range[1]);
	if (direct.length > 0) return direct;
	const name = range[1] === range[0] + 1 ? tokens[range[0]] : undefined;
	if (name?.type !== "name") return [];
	const declared = tokens.findIndex(
		(token, k) =>
			isName(token, name.value) && isName(tokens[k - 1], "const") && isPunct(tokens[k + 1], "="),
	);
	return declared < 0 ? [] : made(declared + 2, valueEnd(tokens, declared + 2));
}

// Whether a child's script, tokens[range], is a path made from one literal against import.meta.url
// (fileURLToPath(new URL(…, import.meta.url)) or new URL(…, import.meta.url).pathname), or a name
// that one const declaration of the file, whose block holds the use, binds to one and nothing binds
// again (bindingSites).
function placedScript(tokens: readonly Token[], range: readonly [number, number]): boolean {
	const made = (start: number, end: number): boolean => {
		const shape = urlShape(tokens, start, end);
		return shape?.placed === true && !isName(tokens[end - 1], "href");
	};
	if (made(range[0], range[1])) return true;
	const name = range[1] === range[0] + 1 ? tokens[range[0]] : undefined;
	if (name?.type !== "name") return false;
	const bindings = tokens.flatMap((token, k) =>
		isName(token, name.value) &&
		!memberDot(tokens, k - 1) &&
		!annotation(tokens, k) &&
		rebinds(tokens, k)
			? [k]
			: [],
	);
	const [only] = bindings;
	if (bindings.length !== 1 || only === undefined || !isName(tokens[only - 1], "const"))
		return false;
	if (!isPunct(tokens[only + 1], "=")) return false;
	if (bindingSites(tokens, name.value).some((site) => site !== only)) return false;
	// A const in a loop's head holds in its loop alone.
	const block = blockOf(tokens, only);
	const head = isPunct(tokens[openerBefore(tokens, only)], "(");
	if (head || range[0] < block.start || range[0] > block.end) return false;
	return made(only + 2, valueEnd(tokens, only + 2));
}

// The environment names that set what Node loads first or where it finds modules, in any case, as
// Windows reads them.
const NODE_ENV = /^node_/i;

// Whether a child's options, tokens[range] (none at all included), are options optionLiteral reads
// that set nothing Node loads or runs first: no env, execArgv or execPath key. An env, whatever it
// holds, can set what the child's Node or the system's loader loads (NODE_OPTIONS, LD_PRELOAD,
// DYLD_INSERT_LIBRARIES) or which program a name runs (PATH).
function plainOptions(
	tokens: readonly Token[],
	range: readonly [number, number] | undefined,
): boolean {
	if (range === undefined) return true;
	const open = optionLiteral(tokens, range[0], range[1]);
	if (open < 0) return false;
	return argumentsOf(tokens, open).args.every(([from]) => {
		const key = tokens[from];
		if (key === undefined || key.type === "punct") return false;
		return !["env", "execArgv", "execPath"].includes(key.value);
	});
}

// The ) that ends a load whose only argument is tokens[at], past the comma a formatter writes after
// an argument on a line of its own; -1 where another argument follows.
function soleEnd(tokens: readonly Token[], at: number): number {
	const end = isPunct(tokens[at + 1], ",") ? at + 2 : at + 1;
	return isPunct(tokens[end], ")") ? end : -1;
}

// Whether the string at tokens[at] is the one argument of a getBuiltinModule call, by any owner.
function builtinCall(tokens: readonly Token[], at: number): boolean {
	return (
		isPunct(tokens[at - 1], "(") &&
		soleEnd(tokens, at) >= 0 &&
		isName(tokens[at - 2], "getBuiltinModule")
	);
}

// The member a token reads of an object: a name after a dot, one plain string in brackets after a
// value, or a key or shorthand name of a pattern (patternStart); null for any other, and in a type.
function memberName(
	tokens: readonly Token[],
	found: readonly Scanned[],
	at: number,
): string | null {
	const token = tokens[at];
	if (token === undefined || annotation(tokens, at)) return null;
	if (token.type === "string") {
		const bracket = isPunct(tokens[at - 1], "[") && memberBracket(tokens, at - 1, true);
		return bracket && isPunct(tokens[at + 1], "]") ? wordAt(tokens, found, at) : null;
	}
	if (token.type !== "name") return null;
	if (isPunct(tokens[at - 1], ".") && !isPunct(tokens[at - 2], ".")) return token.value;
	const lead = isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",");
	const keyed = [":", ",", "}", "="].some((mark) => isPunct(tokens[at + 1], mark));
	const open = openerBefore(tokens, at);
	if (!lead || !keyed || !isPunct(tokens[open], "{")) return null;
	return patternStart(tokens, open) < 0 ? null : token.value;
}

// The outermost bracket of the pattern the { or [ at tokens[open] opens or stands in: one declared or
// assigned, or a parameter's or a catch's; -1 where it is no pattern's.
function patternStart(tokens: readonly Token[], open: number): number {
	const outer = openerBefore(tokens, open);
	const listed = isPunct(tokens[outer], "(");
	const placed = outer >= 0 && placedIn(tokens, outer, open);
	const whole = placed && !listed ? patternStart(tokens, outer) : -1;
	if (whole >= 0) return whole;
	const written = writeAfter(tokens, argumentsOf(tokens, open).close) !== null;
	const later = typedLater(tokens, open) !== undefined;
	if (written || later || declaringWord(tokens, open) >= 0) return open;
	if (!placed || !listed) return -1;
	const { close } = argumentsOf(tokens, outer);
	const led = isPunct(tokens[close + 1], "{") || arrowAt(tokens, close + 1);
	return led || bodyAfter(tokens, close) >= 0 ? open : -1;
}

// Whether the .constructor read that ends at tokens[at], of the member chain from tokens[first], only
// reads its name or compares it.
function constructorRead(
	tokens: readonly Token[],
	at: number,
	first: number = chainStart(tokens, at),
): boolean {
	const next = tokens[at + 1];
	if (isPunct(next, ".") && isName(tokens[at + 2], "name")) return true;
	const comparedTo = (isPunct(next, "=") || isPunct(next, "!")) && isPunct(tokens[at + 2], "=");
	const before = tokens[first - 1];
	const typed = isName(before, "typeof");
	const compared =
		isPunct(before, "=") && (isPunct(tokens[first - 2], "=") || isPunct(tokens[first - 2], "!"));
	return comparedTo || typed || compared;
}

// Vite's and Vitest's own loaders, which load or run the module, config or test file they are
// given, by whatever they name it: Vite's module runner import, a dev server's SSR load, a config
// file load, Vitest's programmatic starts, and Vitest's test runner and its file import.
const LOADER_NAMES = new Set([
	...["runnerImport", "ssrLoadModule", "loadConfigFromFile", "createVitest", "startVitest"],
	...["TestRunner", "importFile"],
]);
// Vite's calls that load the config file their options' root holds, or the working folder's, unless
// configFile is false: a preview server, a build, createBuilder's builds and a resolved config.
const VITE_CALLS = new Set(["preview", "build", "createBuilder", "resolveConfig"]);

// Each use of Vite's and Vitest's own loaders: one of LOADER_NAMES, by name, or as a string that
// is a computed member's key or an object's, but in an import clause under its own name or a type
// query; a module runner's import, a member named import read by name or by a string key, as a dev
// server's environments, a module runner and a Vitest project load a module so; and a use of one
// of VITE_CALLS, by a name imported from vite or as a member of vite's namespace, but as an
// object's key, that isn't a call whose options are an object literal that sets configFile to
// false, with no spread or computed key.
function loaderUses(text: string, tokens: readonly Token[], found: readonly Scanned[]): Unplaced[] {
	const items: Unplaced[] = [];
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	const vite = viteBindings(tokens);
	for (const [k, token] of tokens.entries()) {
		const typed = isName(tokens[k - 1], "typeof");
		// An object's key, or a key a pattern takes: { ssrLoadModule: … }, { "runnerImport": r } = vite.
		const lead = isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",");
		const key = lead && isPunct(tokens[k + 1], ":");
		// A pattern's key named import takes a module runner's import as a member read does: const {
		// import: load } = runner.
		const keyedImport =
			key &&
			(token.type === "name" || token.type === "string") &&
			wordAt(tokens, found, k) === IMPORT &&
			patternKey(tokens, k);
		if (keyedImport) {
			report(IMPORT, k);
			continue;
		}
		if (token.type === "string") {
			const bracket = isPunct(tokens[k - 1], "[") && memberBracket(tokens, k - 1);
			const word = bracket || key ? wordAt(tokens, found, k) : null;
			if (word !== null && (LOADER_NAMES.has(word) || (bracket && word === IMPORT))) {
				report(word, k);
			}
			continue;
		}
		if (token.type !== "name" || typed) continue;
		// A member, not a spread's import (...import.meta.glob(…)).
		if (isName(token, IMPORT) && isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) {
			report(token.value, k);
			continue;
		}
		if (imported(tokens, k)) {
			// A loader renamed in an import clause is read by no name here.
			if (LOADER_NAMES.has(token.value) && isName(tokens[k + 1], "as")) report(token.value, k);
			continue;
		}
		if (LOADER_NAMES.has(token.value)) {
			report(token.value, k);
			continue;
		}
		const member = memberDot(tokens, k - 1);
		const owner = tokens[k - 2];
		const spaced = member && owner?.type === "name" && vite.spaces.has(owner.value);
		const call = member
			? spaced && VITE_CALLS.has(token.value)
				? token.value
				: undefined
			: vite.names.get(token.value);
		if (call === undefined || key) continue;
		if (!isPunct(tokens[k + 1], "(") || !configless(tokens, k + 1)) report(call, k);
	}
	return items;
}

// Whether the key at tokens[at] is a destructuring pattern's (patternStart).
function patternKey(tokens: readonly Token[], at: number): boolean {
	const open = openerBefore(tokens, at);
	return isPunct(tokens[open], "{") && patternStart(tokens, open) >= 0;
}

// Vite's and Vitest's modules whose members load or run modules, config files or test files: Vite's
// API, its module runner and its internals, and Vitest's node API, its worker, its runtime and its
// browser internals.
const VITE_MODULES = new Set([
	...["vite", "vite/module-runner", "vite/internal"],
	...["vitest/node", "vitest/worker", "vitest/runtime", "vitest/internal/browser"],
]);
// Their members that load nothing, by module: Vite's config helpers, and Vitest's base sequencer and
// its task lookup.
const VITE_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["vite", new Set(["defineConfig", "mergeConfig"])],
	["vitest/node", new Set(["BaseSequencer", "experimental_getRunnerTask"])],
]);

// Each use of VITE_MODULES that loaderUses can't read, by any form that loads one (an import or
// export, import(), require, a made require or vi.importActual): the module handed on whole, called,
// re-exported whole or read by a string or computed key; and a member but one VITE_MEMBERS holds, a
// loader (LOADER_NAMES) by its own name, which loaderUses reads wherever it stands, and one of
// vite's VITE_CALLS where loaderUses reads it: in vite's own import clause, or as a member of
// vite's namespace bound there.
function viteUses(text: string, tokens: readonly Token[], found: readonly Scanned[]): Unplaced[] {
	const items: Unplaced[] = [];
	const vite = viteBindings(tokens);
	const moduleOf = (value: string): string | null => (VITE_MODULES.has(value) ? value : null);
	for (const use of builtinUses(tokens, found, moduleOf)) {
		const { module, member, at } = use;
		const own = member !== null && isName(tokens[at], member);
		const spaced = memberDot(tokens, at - 1) && vite.spaces.has(tokens[at - 2]?.value ?? "");
		const allowed =
			member !== null &&
			!use.keyed &&
			((VITE_MEMBERS.get(module)?.has(member) ?? false) ||
				(own && LOADER_NAMES.has(member)) ||
				(own && module === "vite" && VITE_CALLS.has(member) && (imported(tokens, at) || spaced)));
		if (allowed) continue;
		items.push({ call: member ?? module, why: "unread", tokens: useText(text, tokens, at) });
	}
	return items;
}

// The names a module's import clauses bind to VITE_CALLS from vite, by the call each stands for,
// and to vite's namespace or default export; a type-only clause binds none.
function viteBindings(tokens: readonly Token[]): {
	readonly names: ReadonlyMap<string, string>;
	readonly spaces: ReadonlySet<string>;
} {
	const names = new Map<string, string>();
	const spaces = new Set<string>();
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "string" || token.value !== "vite" || !isName(tokens[k - 1], FROM)) continue;
		let start = k - 2;
		while (start > 0 && !isName(tokens[start], IMPORT) && !isPunct(tokens[start], ";")) start--;
		if (!isName(tokens[start], IMPORT) || isName(tokens[start + 1], "type")) continue;
		for (let at = start + 1; at < k - 1; at++) {
			const name = tokens[at];
			if (name?.type !== "name" || ["as", "type"].includes(name.value)) continue;
			const before = tokens[at - 1];
			if (isName(before, "as")) {
				if (isPunct(tokens[at - 2], "*")) spaces.add(name.value);
				continue;
			}
			if (at === start + 1) {
				spaces.add(name.value);
				continue;
			}
			if (isName(before, "type") || !VITE_CALLS.has(name.value)) continue;
			const alias = isName(tokens[at + 1], "as") ? tokens[at + 2] : undefined;
			names.set(alias?.value ?? name.value, name.value);
		}
	}
	return { names, spaces };
}

// Whether a Vite call's arguments, from the ( at tokens[open], start with options optionLiteral
// reads that set configFile to false.
function configless(tokens: readonly Token[], open: number): boolean {
	const first = argumentsOf(tokens, open).args[0];
	if (first === undefined) return false;
	const literal = optionLiteral(tokens, first[0], first[1]);
	if (literal < 0) return false;
	let off = false;
	for (const [from, to] of argumentsOf(tokens, literal).args) {
		const key = tokens[from];
		if (key?.value === "configFile") {
			if (
				!isPunct(tokens[from + 1], ":") ||
				to !== from + 3 ||
				!isName(tokens[from + 2], "false")
			) {
				return false;
			}
			off = true;
		}
	}
	return off;
}

// The names by which Vite matches a module's files against patterns, at import.meta.
const GLOB_NAMES = new Set(["glob", "globEager", "globEagerDefault"]);

// Each use of import.meta the reader can't read: the object itself as a value or by a computed
// key; a glob of it but the plain call on literal patterns that globPattern reads, through a
// non-null assertion, an optional call, parentheses or a cast among them; and its vitest (Vitest's
// in-source test API) but through members by name, as a value, by a computed key or through a
// destructuring among them.
function metaUses(text: string, tokens: readonly Token[]): Unplaced[] {
	const items: Unplaced[] = [];
	const report = (call: string, at: number): void => {
		items.push({ call, why: "unread", tokens: useText(text, tokens, at) });
	};
	for (const [k, token] of tokens.entries()) {
		if (!isName(token, IMPORT) || !isPunct(tokens[k + 1], ".") || !isName(tokens[k + 2], "meta")) {
			continue;
		}
		let at = k + 3;
		const asserted = isPunct(tokens[at], "!") && !isPunct(tokens[at + 1], "=");
		if (asserted) at++;
		const optional = isPunct(tokens[at], "?") && isPunct(tokens[at + 1], ".");
		if (optional) at++;
		const name = tokens[at + 1];
		if (!isPunct(tokens[at], ".") || name?.type !== "name") report("meta", k);
		else if (GLOB_NAMES.has(name.value)) {
			if (asserted || optional || !plainGlob(tokens, at + 1)) report(name.value, k);
		} else if (name.value === "vitest" && !namedChain(tokens, at + 2)) report(name.value, k);
	}
	return items;
}

// Whether the glob name at tokens[at] is called at once, past type arguments, on one plain string
// or an array of them.
function plainGlob(tokens: readonly Token[], at: number): boolean {
	let open = at + 1;
	if (isPunct(tokens[open], "<")) {
		for (let depth = 0; open < tokens.length; open++) {
			if (isPunct(tokens[open], "<")) depth++;
			else if (isPunct(tokens[open], ">") && --depth === 0) break;
		}
		open++;
	}
	if (!isPunct(tokens[open], "(")) return false;
	const first = argumentsOf(tokens, open).args[0];
	if (first === undefined) return false;
	const [start, end] = first;
	const plain = (k: number): boolean => tokens[k]?.type === "string" && step(tokens, k) === k + 1;
	if (end === start + 1) return plain(start);
	if (!isPunct(tokens[start], "[") || argumentsOf(tokens, start).close !== end - 1) return false;
	return argumentsOf(tokens, start).args.every(([from, to]) => to === from + 1 && plain(from));
}

// Whether the member chain from tokens[at] reads one member or more, each by name, before it ends
// with no computed key.
function namedChain(tokens: readonly Token[], at: number): boolean {
	let named = 0;
	for (let k = at; ; ) {
		if (isPunct(tokens[k], "!") && !isPunct(tokens[k + 1], "=")) k++;
		const optional = isPunct(tokens[k], "?") && isPunct(tokens[k + 1], ".");
		const dot = optional ? k + 1 : k;
		if (!isPunct(tokens[dot], ".") || tokens[dot + 1]?.type !== "name") {
			const keyed =
				isPunct(tokens[dot], "[") || (isPunct(tokens[dot], ".") && isPunct(tokens[dot + 1], "["));
			return named > 0 && !keyed;
		}
		named++;
		k = dot + 2;
	}
}

// The index of the ( a name at tokens[at] is called with, past type arguments (vi.importActual<T>(…));
// -1 where it isn't called.
function callAfter(tokens: readonly Token[], at: number): number {
	if (isPunct(tokens[at + 1], "(")) return at + 1;
	if (!isPunct(tokens[at + 1], "<")) return -1;
	let depth = 0;
	for (let k = at + 1; k < tokens.length && k < at + 256; k++) {
		if (isPunct(tokens[k], "<")) depth++;
		else if (isPunct(tokens[k], ">") && !isPunct(tokens[k - 1], "=") && --depth === 0) {
			return isPunct(tokens[k + 1], "(") ? k + 1 : -1;
		}
	}
	return -1;
}

// Whether tokens[at] stands in a type annotation (annotations), as in let worker: Worker or
// (f: [Function]) => void, or is what a function gives in a type alias.
function annotation(tokens: readonly Token[], at: number): boolean {
	if (annotations(tokens)[at] === 1) return true;
	return isPunct(tokens[at - 1], ":") && isPunct(tokens[at - 2], ")") && aliasType(tokens, at);
}

// Which tokens stand in the type after the : of a name, a pattern, a field or a function
// (typeColon), or in a type parameter's constraint and the default after it, each type read as far
// as TypeScript reads it (endOfType), once for each token list.
const ANNOTATIONS = new WeakMap<readonly Token[], Uint8Array>();
function annotations(tokens: readonly Token[]): Uint8Array {
	const known = ANNOTATIONS.get(tokens);
	if (known !== undefined) return known;
	const marked = new Uint8Array(tokens.length);
	const mark = (from: number): number => {
		const end = Math.max(endOfType(tokens, from), from);
		marked.fill(1, from, end);
		return end;
	};
	for (const [k, token] of tokens.entries()) {
		if (isPunct(token, ":") && typeColon(tokens, k)) mark(k + 1);
		if (!isName(token, "extends") || !constrains(tokens, k)) continue;
		const end = mark(k + 1);
		if (isPunct(tokens[end], "=")) mark(end + 1);
	}
	ANNOTATIONS.set(tokens, marked);
	return marked;
}

// Whether the : at tokens[colon] starts a type: a declared name's or pattern's, a parameter's, what a
// function gives, or a class's field's, whose name or modifiers follow the class's { or another
// member's ; or }. After a }, a key but a name may go on with a value (c ? {}[key] : a).
function typeColon(tokens: readonly Token[], colon: number): boolean {
	if (returnLists(tokens).has(colon - 1) || annotated(tokens, colon)) return true;
	const marked = isPunct(tokens[colon - 1], "?") || isPunct(tokens[colon - 1], "!");
	const last = marked ? colon - 2 : colon - 1;
	const closes = isPunct(tokens[last], "}") || isPunct(tokens[last], "]");
	let first = closes ? matchingOpener(tokens, last) : last;
	const listed = isPunct(tokens[first - 1], ",") || tokens[first]?.line === false;
	if (listed && typedLater(tokens, first) !== undefined) return true;
	if (tokens[last]?.type !== "name" && isPunct(tokens[first - 1], "}")) return false;
	if (isPunct(tokens[first - 1], "#")) first--;
	while (MEMBER_MODIFIERS.has(tokens[first - 1]?.value ?? "")) first--;
	return startsStatement(tokens, first) && classOpens(tokens, openerBefore(tokens, colon));
}

// Whether the extends at tokens[at] is a type parameter's, <A extends B> or <A, const B extends C>, not
// a class's or a member's of that name after a get, a set or an async.
function constrains(tokens: readonly Token[], at: number): boolean {
	const name = tokens[at - 1];
	if (name?.type !== "name" || isName(name, "class") || MEMBER_MODIFIERS.has(name.value))
		return false;
	let first = at - 1;
	while (["const", "in", "out"].some((word) => isName(tokens[first - 1], word))) first--;
	return isPunct(tokens[first - 1], "<") || isPunct(tokens[first - 1], ",");
}

// Whether the { at tokens[open] opens a class's or an interface's own body, not an object or a
// function in its head.
function classOpens(tokens: readonly Token[], open: number): boolean {
	const typed = isPunct(tokens[open - 1], ">") && !isPunct(tokens[open - 2], "=");
	return (typed || endsValue(tokens, open - 1)) && headedByClass(tokens, open);
}

// The scopes of a file's own bindings of loading names that hold no loading value: a parameter, a
// catch's binding, a pattern's name, a class or function declared, or a name declared with another
// value (ownName). A use of the name inside one reads that binding.
function ownScopes(
	tokens: readonly Token[],
	names: Aliases,
	more: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, readonly Block[]> {
	const scopes = new Map<string, Block[]>();
	const loading = new Set([
		...["require", "module", "eval", "Function", ...names.requires, ...names.makers],
		...[...names.made.keys(), ...names.mockers, ...names.workers, ...more],
	]);
	for (const [b, token] of tokens.entries()) {
		if (token.type !== "name" || !loading.has(token.value)) continue;
		const block = ownName(tokens, b)?.scope ?? null;
		if (block === null || GLOBAL_NAMES.has(valueName(tokens, b))) continue;
		// A declaration whose first declarator's value is a loading one binds a loading name, which this
		// isn't.
		const equals = typed(tokens, b + 1);
		if (declaringWord(tokens, b) === b - 1 && isPunct(tokens[equals], "=")) {
			const made = makerValue(tokens, equals + 1, valueEnd(tokens, equals + 1), names.makers) >= 0;
			if (loading.has(valueName(tokens, b)) || made) continue;
		}
		scopes.set(token.value, [...(scopes.get(token.value) ?? []), block]);
	}
	return scopes;
}

// The name that starts the value of the declaration of tokens[at], past parentheses; "" for none.
function valueName(tokens: readonly Token[], at: number): string {
	const equals = typed(tokens, at + 1);
	if (declaringWord(tokens, at) < 0 || !isPunct(tokens[equals], "=")) return "";
	let first = equals + 1;
	while (isPunct(tokens[first], "(")) first++;
	return tokens[first]?.type === "name" ? (tokens[first]?.value ?? "") : "";
}

// The block in which the name at tokens[at] is a value the file binds there itself, so that it is no
// global: the braces around a declaration, or the loop whose head holds it, the function or the catch
// block with a parameter or a binding of that name, and a function expression of that name. null for
// any other place: a write, a type, an ambient declaration, an export clause's name, a class
// expression's own name and a class's field bind none.
function ownBlock(tokens: readonly Token[], at: number): Block | null {
	if (typeName(tokens, at)) return null;
	if (arrowAt(tokens, at + 1)) return { start: at, end: arrowEnd(tokens, at + 3) };
	const lead = tokens[at - 1];
	if (isName(lead, "function") || isName(lead, "class")) {
		let head = at - 1;
		while (["async", "abstract"].some((word) => isName(tokens[head - 1], word))) head--;
		const stands =
			startsStatement(tokens, head) ||
			["export", "default"].some((word) => isName(tokens[head - 1], word));
		if (isName(lead, "class")) return stands ? blockOf(tokens, at) : null;
		const open = isPunct(tokens[at + 1], "<") ? typeArgumentsEnd(tokens, at + 1) + 1 : at + 1;
		const body = parameterBlock(tokens, open);
		return stands && body !== null ? blockOf(tokens, at) : body;
	}
	for (let target = at; ; ) {
		const word = declaringWord(tokens, target);
		const open = openerBefore(tokens, target);
		if (word >= 0) {
			if (isName(tokens[word - 1], "declare")) return null;
			if (!isPunct(tokens[open], "(")) return blockOf(tokens, word);
			return { start: open, end: loopEnd(tokens, argumentsOf(tokens, open).close) };
		}
		if (open < 0 || !standsAlone(tokens, at) || !placedIn(tokens, open, target)) return null;
		if (isPunct(tokens[open], "(")) return parameterBlock(tokens, open);
		target = open;
	}
}

// The word of the declaration that binds the name or the pattern at tokens[target], as its first
// declarator or as a later one with a value; -1 for none.
function declaringWord(tokens: readonly Token[], target: number): number {
	const words = tokens[target]?.line === true ? [] : ["const", "let", "var", "using"];
	if (words.some((word) => isName(tokens[target - 1], word))) return target - 1;
	const pattern = isPunct(tokens[target], "{") || isPunct(tokens[target], "[");
	const last = pattern ? argumentsOf(tokens, target).close : target;
	const equals = typed(tokens, last + 1);
	if (!isPunct(tokens[target - 1], ",") || !isPunct(tokens[equals], "=")) return -1;
	const declared = declaredTarget(tokens, equals);
	if (declared?.at !== last) return -1;
	// A type parameter's default, in a value before it, is no declarator: const f = <A, b = B>() => 1.
	return angled(tokens, declared.word, target) ? -1 : declared.word;
}

// The function whose parameters, or the catch whose binding, stand in the parentheses at tokens[open],
// from there to the end of its body; null for any other parentheses.
function parameterBlock(tokens: readonly Token[], open: number): Block | null {
	if (!isPunct(tokens[open], "(")) return null;
	const { close } = argumentsOf(tokens, open);
	const typed = returnLists(tokens).has(close);
	const after = typed ? bodyAfter(tokens, close) : close + 1;
	if (arrowAt(tokens, after)) return { start: open, end: arrowEnd(tokens, after + 2) };
	const body = isPunct(tokens[after], "{") && !statementHead(tokens, open);
	if (!body || !(typed || functionLed(tokens, open) || headed(tokens, open))) return null;
	return { start: open, end: argumentsOf(tokens, after).close };
}

// The last token of the statement a loop's head, whose ) is tokens[close], repeats: past the heads of
// other loops and ifs, its block's } or its expression's end.
function loopEnd(tokens: readonly Token[], close: number): number {
	let at = close + 1;
	for (;;) {
		const open = isName(tokens[at + 1], "await") ? at + 2 : at + 1;
		const head = tokens[at]?.type === "name" && STATEMENT_HEADS.has(tokens[at]?.value ?? "");
		if (!head || !isPunct(tokens[open], "(")) break;
		at = argumentsOf(tokens, open).close + 1;
	}
	return arrowEnd(tokens, at, true);
}

// The last token of an arrow's body that starts at tokens[from]: a block's }, or its expression's, read
// no further than a function type's return type goes: up to an =, a {, the > of type arguments or the
// : of a conditional around the arrow, and a line no value goes on with. A loop's statement, which
// reads the same, goes on past an =.
function arrowEnd(tokens: readonly Token[], from: number, statement = false): number {
	if (isPunct(tokens[from], "{")) return argumentsOf(tokens, from).close;
	const end = valueEnd(tokens, from);
	const outer = openerBefore(tokens, from);
	let asked = 0;
	for (let k = step(tokens, from); k < end; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined || openerBefore(tokens, k) !== outer) continue;
		const last = tokens[k - 1];
		const closes = isPunct(last, ">") && !isPunct(tokens[k - 2], "=");
		if (!closes && !mayEndValue(tokens, k - 1)) continue;
		if (token.type !== "punct") {
			const operator = ["in", "instanceof"].some((word) => isName(token, word));
			if (token.line && !operator) return k - 1;
			continue;
		}
		if (isPunct(token, "{") || breaksLine(tokens, k)) return k - 1;
		if (isPunct(token, ">")) {
			const pair = anglePair(tokens, k);
			if (pair >= 0 && pair < from) return k - 1;
		}
		// An = but an arrow's and a comparison's: ==, !=, <= or >=, but not after a type's own >.
		const joined =
			["=", "!", "<", ">"].some((mark) => isPunct(last, mark)) && last?.end === token.start;
		const compares = joined && !(closes && anglePair(tokens, k - 1) >= from);
		const equals = isPunct(token, "=") && !compares && !isPunct(tokens[k + 1], "=");
		if (equals && !statement && !arrowAt(tokens, k)) return k - 1;
		if (conditional(tokens, token, k)) asked++;
		else if (isPunct(token, ":") && !returnLists(tokens).has(k - 1) && asked-- === 0) return k - 1;
	}
	return end - 1;
}

// Whether tokens[at] starts a line no value on the line above goes on with: a block, a decorator, an
// update, a ~ or a !, but not a !=.
function breaksLine(tokens: readonly Token[], at: number): boolean {
	const token = tokens[at];
	if (token?.type !== "punct" || !token.line) return false;
	if (isPunct(token, "!") && isPunct(tokens[at + 1], "=")) return false;
	return ["{", "@", "++", "--", "~", "!"].includes(token.value);
}

// Whether the name at tokens[at] is one an import clause binds.
function imported(tokens: readonly Token[], at: number): boolean {
	const led = (word: string): boolean => isName(tokens[at - 1], word);
	if (led(IMPORT) || ((led("as") || led("type")) && isName(tokens[at + 1], FROM))) return true;
	const open = openerBefore(tokens, at);
	if (!isPunct(tokens[open], "{")) return false;
	const close = argumentsOf(tokens, open).close;
	// import { … } from, or import name, { … } from.
	const lead = isPunct(tokens[open - 1], ",") ? open - 3 : open - 1;
	return isName(tokens[close + 1], FROM) && isName(tokens[lead], IMPORT);
}

// Where a binding at tokens[at] holds: a parameter's function body (a block, or an arrow's
// expression), and otherwise the braces around it.
function scopeOf(tokens: readonly Token[], at: number): Block {
	for (let open = openerBefore(tokens, at); open >= 0; open = openerBefore(tokens, open)) {
		if (!isPunct(tokens[open], "(")) continue;
		const close = argumentsOf(tokens, open).close;
		const typed = bodyAfter(tokens, close);
		const after = typed >= 0 ? typed : close + 1;
		const arrow = isPunct(tokens[after], "=") && isPunct(tokens[after + 1], ">");
		const body = arrow ? after + 2 : after;
		if (isPunct(tokens[body], "{")) return { start: body, end: argumentsOf(tokens, body).close };
		if (arrow) return { start: body, end: valueEnd(tokens, body) };
	}
	// The block around the declaration, not a pattern's braces: const { window } = claim.
	for (let open = openerBefore(tokens, at); open >= 0; open = openerBefore(tokens, open)) {
		if (blockAt(tokens, open)) return { start: open, end: argumentsOf(tokens, open).close };
	}
	return { start: 0, end: tokens.length };
}

// --- the places a loading value is read in ---

// A loading value's reference, tokens[start, end] with both ends in, once the wrappers that hand its
// value on unchanged are taken off: parentheses around it, an as or satisfies cast after it, a <T>
// cast before it, a non-null assertion, the last place of a comma group, and vi.mocked( ) around it,
// which returns what it is given. wrapped says whether any was there, mocked whether vi.mocked was.
interface Reference {
	readonly start: number;
	readonly end: number;
	readonly wrapped: boolean;
	readonly mocked: boolean;
}

// Where a type that starts at tokens[from] ends: at a mark or a word no type holds at its own level,
// or at a line that starts after a whole type.
function typeEnd(tokens: readonly Token[], from: number): number {
	let depth = 0;
	// The extends at the type's own level whose ? is still to come: A extends B ? C : D.
	let conditions = 0;
	for (let k = from; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (token.type === "punct") {
			if (token.value === "=" && isPunct(tokens[k + 1], ">")) {
				k++;
				continue;
			}
			if (OPENERS.has(token.value) || token.value === "<") depth++;
			else if (CLOSERS.has(token.value) || token.value === ">") {
				if (depth === 0) return k;
				depth--;
			} else if (depth === 0 && conditions > 0 && token.value === "?") conditions--;
			else if (depth === 0 && [",", ";", "=", "?", "!"].includes(token.value)) return k;
		} else if (depth === 0 && k > from) {
			if (isName(token, "as") || isName(token, "satisfies")) return k;
			if (isName(token, "extends")) conditions++;
			const last = tokens[k - 1];
			if (token.line && (last?.type !== "punct" || [")", "]", ">"].includes(last.value))) return k;
		}
	}
	return tokens.length;
}

// The reference tokens[start, end] stands for, past the wrappers around it.
function unwrapped(
	tokens: readonly Token[],
	start: number,
	end: number,
	names: Aliases,
): Reference {
	let s = start;
	let e = end;
	let wrapped = false;
	let mocked = false;
	for (;;) {
		const next = tokens[e + 1];
		if (isPunct(next, "!") && !differs(tokens, e + 1)) {
			e++;
			wrapped = true;
			continue;
		}
		if (isName(next, "as") || isName(next, "satisfies")) {
			e = typeEnd(tokens, e + 2) - 1;
			wrapped = true;
			continue;
		}
		const before = tokens[s - 1];
		if (isPunct(before, ">") && !isPunct(tokens[s - 2], "=")) {
			const open = typeArgumentsStart(tokens, s - 1);
			if (open >= 0 && !endsValue(tokens, open - 1)) {
				s = open;
				wrapped = true;
				continue;
			}
		}
		const close = tokens[e + 1];
		if (isPunct(close, ")") && close?.head !== true) {
			const open = matchingOpener(tokens, e + 1);
			const owner = tokens[open - 3];
			// vi.mocked(x) returns x.
			const mocker =
				open === s - 1 &&
				isName(tokens[open - 1], "mocked") &&
				memberDot(tokens, open - 2) &&
				owner?.type === "name" &&
				names.mockers.has(owner.value) &&
				!memberDot(tokens, open - 4) &&
				helperCall(tokens, open) !== "";
			if (mocker) {
				s = open - 3;
				e++;
				wrapped = true;
				mocked = true;
				continue;
			}
			const group = open >= 0 && open < s && !endsValue(tokens, open - 1);
			const last =
				open === s - 1 ||
				(isPunct(before, ",") &&
					topLevel(tokens, s, e + 1, (token) => isPunct(token, ",")) < 0 &&
					lastComma(tokens, open, e + 1) === s - 1);
			if (group && last) {
				s = open;
				e++;
				wrapped = true;
				continue;
			}
		}
		return { start: s, end: e, wrapped, mocked };
	}
}

// The last comma at the level of the brackets tokens[open] opens and tokens[close] closes; -1 for
// none.
function lastComma(tokens: readonly Token[], open: number, close: number): number {
	let last = -1;
	topLevel(tokens, open + 1, close, (token, at) => {
		if (isPunct(token, ",")) last = at;
		return false;
	});
	return last;
}

// Where a loading value is read, past its wrappers: called or constructed in place (the call's
// reader reads it, so a wrapped one is other), a member by name or by a key in brackets, typeof,
// compared, bound whole by a plain const declaration (alias), spread, listed by Object.keys, entries
// or values, a vi.mocked value's mock member (mock), given to expect with a matcher that hands it
// to nothing (expect), exported under any name (export), and any other place (other).
type Place =
	| "call"
	| "member"
	| "typeof"
	| "compare"
	| "alias"
	| "spread"
	| "listing"
	| "mock"
	| "expect"
	| "export"
	| "other";

interface Read {
	readonly place: Place;
	readonly ref: Reference;
	// A member's name token (or a keyed member's [), an alias's bound name, a call's (; -1 for none.
	readonly at: number;
	// A member's name or its key's string, an alias's name, and a spread's bracket.
	readonly name: string | null;
}

// expect's matchers that read the value they are given and hand it to nothing: a strict comparison,
// a type check and a check of it being set, anywhere; and the mock matchers, which read a mock's
// calls, where the file registers no matcher, equality tester or snapshot serializer of its own.
const PLAIN_MATCHERS = new Set(["toBe", "toBeTypeOf", "toBeDefined", "toBeUndefined", "toBeNull"]);
const MOCK_MATCHERS = new Set([
	...["toHaveBeenCalled", "toHaveBeenCalledTimes", "toHaveBeenCalledWith"],
	...["toHaveBeenLastCalledWith", "toHaveBeenNthCalledWith"],
]);
const REGISTRATIONS = new Set(["extend", "addEqualityTesters", "addSnapshotSerializer"]);

// Whether a module registers a matcher, an equality tester or a snapshot serializer: any member so
// named, called or not.
const registers = (tokens: readonly Token[]): boolean =>
	tokens.some(
		(token, k) =>
			token.type === "name" && REGISTRATIONS.has(token.value) && memberDot(tokens, k - 1),
	);

// Whether the reference tokens[s, e] is compared with ===, !==, or == or != against null or
// undefined: a comparison that runs no hook of the value. Any other comparison may.
function compared(tokens: readonly Token[], s: number, e: number): boolean {
	const nil = (token: Token | undefined): boolean =>
		isName(token, "null") || isName(token, "undefined");
	const after = tokens[e + 1];
	if ((isPunct(after, "=") || isPunct(after, "!")) && isPunct(tokens[e + 2], "=")) {
		if (isPunct(tokens[e + 3], "=")) return isPunct(after, "=") || isPunct(after, "!");
		const next = tokens[e + 4];
		return nil(tokens[e + 3]) && !isPunct(next, ".") && !isPunct(next, "(") && !isPunct(next, "[");
	}
	if (!isPunct(tokens[s - 1], "=")) return false;
	const mark = tokens[s - 2];
	if (isPunct(mark, "=") && (isPunct(tokens[s - 3], "=") || isPunct(tokens[s - 3], "!")))
		return true;
	if (!isPunct(mark, "=") && !isPunct(mark, "!")) return false;
	return nil(tokens[s - 3]) && !memberDot(tokens, s - 4) && !isPunct(tokens[s - 4], "#");
}

// The const declaration whose one name binds the reference tokens[s, e] whole: const NAME = x or
// const NAME: T = x, with what follows ending the value; the index of NAME and whether export
// starts the declaration. null for any other place.
function constAt(
	tokens: readonly Token[],
	s: number,
	e: number,
): { readonly name: number; readonly exported: boolean } | null {
	if (!isPunct(tokens[s - 1], "=") || !endsAfter(tokens, e)) return null;
	for (let k = s - 2; k >= 0 && k > s - 64; k--) {
		const token = tokens[k];
		if (isPunct(token, ";") || isPunct(token, "{") || isPunct(token, "}")) return null;
		if (!isName(token, "const") || !declarationWord(tokens, k)) continue;
		if (tokens[k + 1]?.type !== "name" || typed(tokens, k + 2) !== s - 1) return null;
		return { name: k + 1, exported: isName(tokens[k - 1], "export") };
	}
	return null;
}

// The target of the declarator whose = is tokens[eq]: in const, let or var, a name or a pattern,
// past a type annotation and the declarators before it in the same list; the name's index or the
// pattern's closing bracket, whether it is a pattern, the keyword, and whether export starts the
// declaration. null for an = that is no declarator's.
function declaredTarget(
	tokens: readonly Token[],
	eq: number,
): {
	readonly at: number;
	readonly pattern: boolean;
	readonly keyword: string;
	readonly word: number;
	readonly exported: boolean;
} | null {
	let keyword = -1;
	for (let k = eq - 1; k >= 0 && k > eq - 256; k--) {
		const token = tokens[k];
		if (token === undefined || isPunct(token, ";")) return null;
		if (token.type === "punct" && CLOSERS.has(token.value)) {
			k = matchingOpener(tokens, k);
			if (k < 0) return null;
			continue;
		}
		if (token.type === "punct" && OPENERS.has(token.value)) return null;
		if (token.type === "name" && DECLARING.has(token.value)) {
			if (declarationWord(tokens, k)) keyword = k;
			break;
		}
	}
	if (keyword < 0) return null;
	for (let at = keyword + 1; at < eq; ) {
		const target = tokens[at];
		const pattern = isPunct(target, "{") || isPunct(target, "[");
		const named = target?.type === "name" || pattern;
		if (!named && at === keyword + 1) return null;
		const last = pattern ? argumentsOf(tokens, at).close : named ? at : at - 1;
		const equals = typed(tokens, last + 1);
		if (equals === eq) {
			const exported = isName(tokens[keyword - 1], "export");
			const word = keyword;
			return { at: last, pattern, keyword: tokens[word]?.value ?? "", word, exported };
		}
		if (isPunct(tokens[equals], ",")) {
			at = equals + 1;
			continue;
		}
		// Past a first declarator, what is no declarator stands in a value's type arguments, after one
		// of their commas: new Map<string, number>().
		const valued = isPunct(tokens[equals], "=");
		if (!valued && at === keyword + 1) return null;
		const end = valueEnd(tokens, valued ? equals + 1 : last + 1);
		if (!isPunct(tokens[end], ",")) return null;
		at = end + 1;
	}
	return null;
}

// Whether the name at tokens[at] stands where a clause lists names: after { or , and before }, ,
// or as.
const clauseName = (tokens: readonly Token[], at: number): boolean =>
	(isPunct(tokens[at - 1], "{") || isPunct(tokens[at - 1], ",")) &&
	(isPunct(tokens[at + 1], "}") || isPunct(tokens[at + 1], ",") || isName(tokens[at + 1], "as"));

// Whether the name at tokens[at] stands in an export clause: export { … } with no from, which
// exports the file's own bindings.
function exportClause(tokens: readonly Token[], at: number): boolean {
	if (!clauseName(tokens, at) && !isName(tokens[at - 1], "as")) return false;
	const open = openerBefore(tokens, at);
	if (!isPunct(tokens[open], "{")) return false;
	const lead = isName(tokens[open - 1], "type") ? open - 2 : open - 1;
	if (!isName(tokens[lead], "export")) return false;
	return !isName(tokens[argumentsOf(tokens, open).close + 1], FROM);
}

// Whether tokens[at] stands in an export clause that names a module after its from, whose names
// are that module's.
function exportedFrom(tokens: readonly Token[], at: number): boolean {
	if (!clauseName(tokens, at) && !isName(tokens[at - 1], "as")) return false;
	const open = openerBefore(tokens, at);
	if (!isPunct(tokens[open], "{")) return false;
	const lead = isName(tokens[open - 1], "type") ? open - 2 : open - 1;
	return (
		isName(tokens[lead], "export") && isName(tokens[argumentsOf(tokens, open).close + 1], FROM)
	);
}

// Where the loading value whose reference is tokens[start, end] is read.
function readAt(
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
	start: number,
	end: number,
	registered: boolean,
): Read {
	const ref = unwrapped(tokens, start, end, names);
	const { start: s, end: e } = ref;
	const read = (place: Place, at = -1, name: string | null = null): Read => ({
		place,
		ref,
		at,
		name,
	});
	const before = tokens[s - 1];
	const next = tokens[e + 1];
	if (isPunct(next, ".") && tokens[e + 2]?.type === "name") {
		const name = tokens[e + 2]?.value ?? "";
		if (ref.mocked) return read(/^mock/.test(name) ? "mock" : "other", e + 2, name);
		return read("member", e + 2, name);
	}
	if (isPunct(next, "[")) {
		const close = argumentsOf(tokens, e + 1).close;
		const plain = close === step(tokens, e + 2) && tokens[e + 2]?.type === "string";
		const key = plain ? wordAt(tokens, found, e + 2) : null;
		return read(ref.mocked ? "other" : "member", e + 1, key);
	}
	const call = callAfter(tokens, e);
	if (call >= 0) return read(ref.wrapped ? "other" : "call", call);
	if (isName(before, "typeof") && !memberDot(tokens, s - 2)) return read("typeof");
	if (compared(tokens, s, e)) return read("compare");
	if (s === e && exportClause(tokens, s)) return read("export");
	if (isName(before, "default") && isName(tokens[s - 2], "export")) return read("export");
	if (isPunct(before, "=") && isName(tokens[s - 2], "export")) return read("export");
	const declared = constAt(tokens, s, e);
	if (declared !== null) {
		const name = tokens[declared.name]?.value ?? null;
		return read(declared.exported ? "export" : "alias", declared.name, name);
	}
	if (isPunct(before, ".") && isPunct(tokens[s - 2], ".") && isPunct(tokens[s - 3], ".")) {
		return read("spread", s - 3, tokens[openerBefore(tokens, s - 3)]?.value ?? null);
	}
	const sole = isPunct(before, "(") && isPunct(next, ")");
	const callee = tokens[s - 2];
	if (sole && memberDot(tokens, s - 3) && isName(tokens[s - 4], "Object")) {
		const listing = ["keys", "entries", "values"].includes(callee?.value ?? "");
		if (listing && helperCall(tokens, s - 1) !== "") return read("listing");
	}
	const expects = isName(callee, "expect") && !memberDot(tokens, s - 3);
	if (sole && expects && spelled(tokens, "expect")) {
		let k = e + 2;
		if (isPunct(tokens[k], ".") && isName(tokens[k + 1], "not")) k += 2;
		const matcher = tokens[k + 1];
		if (isPunct(tokens[k], ".") && matcher?.type === "name" && isPunct(tokens[k + 2], "(")) {
			if (PLAIN_MATCHERS.has(matcher.value)) return read("expect");
			if (MOCK_MATCHERS.has(matcher.value) && !registered) return read("expect");
		}
	}
	return read("other");
}

// Where a loading value reaches what the reader can follow: each use of a loading name read in a
// place the reader names (readAt): a direct call, a thread start, a member the reader knows, an
// import clause's or a declaration's own name, an alias it follows (const r = require), a typeof, a
// comparison that runs no hook, a vi.mocked value's mock member, an expect matcher that hands it to
// nothing, or a type annotation. So a loading name passed as an argument, held in an array or an
// object, returned, exported, used through .call, .apply or .bind, extended, read through brackets
// or a wrapper, or extracted from vi, and a made require's value handed on, are each reported, with
// eval and the Function constructor wherever they stand, and node:module's internal loader.
function valueUses(
	text: string,
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): Unplaced[] {
	const items: Unplaced[] = [];
	const own = ownScopes(tokens, names);
	const registered = registers(tokens);
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "name") continue;
		const kind = loadingKind(tokens, k, names);
		if (kind === null) continue;
		const member = memberDot(tokens, k - 1) || isPunct(tokens[k - 1], "#");
		const local = own.get(token.value)?.some((block) => block.start <= k && k <= block.end);
		if (!member && local === true && !rebinds(tokens, k)) continue;
		if (knownUse(tokens, found, k, kind, names, registered)) continue;
		items.push({ call: token.value, why: "unread", tokens: useText(text, tokens, k) });
	}
	return items;
}

// Whether a module specifier names a module whose names hand on a loader or what one reads:
// node:module, node:worker_threads, node:child_process, node:process and the rest of
// LOADING_BUILTINS, vitest, and VITE_MODULES.
function loadingModule(value: string): boolean {
	const builtin = builtinOf(value);
	if (builtin !== null && LOADING_BUILTINS.has(builtin)) return true;
	return value === "vitest" || VITE_MODULES.has(value);
}

// Each export … from of a loading module: its names, or the whole module, handed on to whatever
// imports this one, where the reader reads them under no name. A type-only clause hands on nothing.
function reexports(text: string, tokens: readonly Token[], found: readonly Scanned[]): Unplaced[] {
	const items: Unplaced[] = [];
	for (const [k, token] of tokens.entries()) {
		if (token.type !== "string" || !isName(tokens[k - 1], FROM)) continue;
		const value = found[token.literal]?.value ?? "";
		// node:vm is refused whole wherever a module names it.
		if (!loadingModule(value) || VM_MODULES.has(value)) continue;
		let start = k - 2;
		while (start > 0 && !isName(tokens[start], IMPORT) && !isName(tokens[start], "export")) start--;
		if (!isName(tokens[start], "export") || isName(tokens[start + 1], "type")) continue;
		items.push({ call: value, why: "unread", tokens: rendered(text, tokens, start, k + 1) });
	}
	return items;
}

// Whether the name at tokens[at] is the one an exported declaration binds: export const, let, var,
// function or class.
const exportedName = (tokens: readonly Token[], at: number): boolean =>
	["const", "let", "var", "function", "class"].some((word) => isName(tokens[at - 1], word)) &&
	isName(tokens[at - 2], "export");

// Whether the name at tokens[at] is a later one an exported const, let or var binds:
// export const tier = 1, mode = ….
function exportedLater(tokens: readonly Token[], at: number): boolean {
	if (!isPunct(tokens[at - 1], ",")) return false;
	for (let k = at - 2; k > 0; k--) {
		const token = tokens[k];
		const keyword = ["const", "let", "var"].some((word) => isName(token, word));
		if (keyword && !memberDot(tokens, k - 1)) return isName(tokens[k - 1], "export");
		if (token?.type !== "punct") continue;
		if (CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (OPENERS.has(token.value) || token.value === ";") return false;
	}
	return false;
}

// Whether the name at tokens[at] stands in a pattern an exported declaration binds, at any depth:
// export const { a, b: [c] } = ….
function exportedPattern(tokens: readonly Token[], at: number): boolean {
	for (let open = openerBefore(tokens, at); open >= 0; open = openerBefore(tokens, open)) {
		if (!isPunct(tokens[open], "{") && !isPunct(tokens[open], "[")) return false;
		const close = argumentsOf(tokens, open).close;
		const eq = typed(tokens, close + 1);
		const declared = isPunct(tokens[eq], "=") ? declaredTarget(tokens, eq) : null;
		if (declared?.at === close) return declared.exported;
	}
	return false;
}

// Whether the use of a loading name of `kind` at tokens[at] is one the reader reads.
function knownUse(
	tokens: readonly Token[],
	found: readonly Scanned[],
	at: number,
	kind: LoadingKind,
	names: Aliases,
	registered: boolean,
): boolean {
	const before = tokens[at - 1];
	const next = tokens[at + 1];
	const member = memberDot(tokens, at - 1) || isPunct(before, "#");
	if (kind === "internal") return false;
	if (!member) {
		// A name of an export clause that names a module is that module's, which reexports reads.
		if (exportedFrom(tokens, at)) return true;
		if (exportClause(tokens, at) || exportedName(tokens, at)) return false;
		if (rebinds(tokens, at) && exportedPattern(tokens, at)) return false;
		// A key of an object, a type or a class, or a declaration of module "…" or module Name.
		const keyed = isPunct(next, ":") || (isPunct(next, "?") && isPunct(tokens[at + 2], ":"));
		const lead =
			["{", ",", ";", "("].some((mark) => isPunct(before, mark)) ||
			MODIFIERS.has(before?.value ?? "");
		if (keyed && lead) return true;
		if (kind === "module" && (next?.type === "string" || next?.type === "name")) return true;
		if (typeName(tokens, at)) return true;
		const written = writtenAt(tokens, at) && !writtenPast(tokens, at);
		if (written || ownName(tokens, at) !== null) return rebound(tokens, at, kind, names);
	}
	const read = readAt(tokens, found, names, chainStart(tokens, at), at, registered);
	if (["typeof", "compare", "mock", "expect"].includes(read.place)) return true;
	if (kind === "eval" || kind === "function" || read.ref.wrapped) return false;
	if (read.place === "call") {
		if (kind === "worker") return isName(tokens[chainStart(tokens, at) - 1], "new");
		return kind !== "maker" || madeHeld(tokens, at, read.at, names);
	}
	// An alias the reader follows: const r = require, v = vi, T = Worker or cr = createRequire.
	if (read.place === "alias")
		return ["require", "mocker", "worker", "maker"].includes(kind) && !member;
	if (read.place !== "member") return false;
	// A type's array: Worker[].
	if (isPunct(next, "[") && isPunct(tokens[at + 2], "]")) return true;
	if (!isPunct(next, ".") || tokens[at + 2]?.type !== "name") return false;
	const property = tokens[at + 2]?.value ?? "";
	const called = callAfter(tokens, at + 2) >= 0;
	if (kind === "require") {
		if (property === "resolve") {
			const paths = isPunct(tokens[at + 3], ".") && isName(tokens[at + 4], "paths");
			return called || (paths && callAfter(tokens, at + 4) >= 0);
		}
		return REQUIRE_MEMBERS.has(property);
	}
	if (kind === "made") return property === "resolve" ? called : REQUIRE_MEMBERS.has(property);
	if (kind === "namespace") {
		const whole = names.modules.get(tokens[at]?.value ?? "") ?? "";
		return !NODE_MODULE.has(whole) || NODE_MODULE_MEMBERS.has(property);
	}
	if (kind === "module") return MODULE_MEMBERS.has(property) && (called || property !== "require");
	// vi.stubEnv sets a variable of process.env, which every process a test starts inherits.
	if (kind === "mocker" && property === "stubEnv") return false;
	if (kind === "mocker") return !MOCKS.has(property) || called;
	return false;
}

// The first token of the member chain that ends at tokens[at] (threads in threads.Worker).
function chainStart(tokens: readonly Token[], at: number): number {
	let k = at;
	while (memberDot(tokens, k - 1) && tokens[k - 2]?.type === "name") k -= 2;
	return k;
}

// Whether a createRequire(…) call whose ( is tokens[open] hands its require on to nothing the reader
// doesn't follow: it is called in place, its resolve is called, or it is bound to a name.
function madeHeld(tokens: readonly Token[], at: number, open: number, names: Aliases): boolean {
	const close = argumentsOf(tokens, open).close;
	if (isPunct(tokens[close + 1], "(")) return true;
	if (isPunct(tokens[close + 1], ".")) {
		return isName(tokens[close + 2], "resolve") && callAfter(tokens, close + 2) >= 0;
	}
	return names.held.has(at);
}

// Whether a binding of a loading name at tokens[at] is one the reader reads: an import clause's
// name, and for Node's require only a const, let or function at a statement's start (the file's own
// require, in its block) or a name a createRequire(…) call is bound to. Any other binding of
// require (var, a parameter, a pattern, an assignment of another value) moves what its calls load.
function rebound(tokens: readonly Token[], at: number, kind: LoadingKind, names: Aliases): boolean {
	if (kind !== "require" || imported(tokens, at)) return true;
	const keyword = tokens[at - 1];
	const declared =
		isName(keyword, "const") || isName(keyword, "let") || isName(keyword, "function");
	if (declared && startsStatement(tokens, at - 1)) return true;
	const name = tokens[at]?.value ?? "";
	return names.made.get(name)?.some((block) => block.start <= at && at <= block.end) === true;
}

// The tokens a use of a loading name at tokens[at] is written with: the call, the brackets or the
// object around it, with a call's callee, or its statement where a block holds it.
function useText(text: string, tokens: readonly Token[], at: number): string {
	const open = openerBefore(tokens, at);
	if (open >= 0 && !blockAt(tokens, open)) {
		let close = argumentsOf(tokens, open).close;
		// The calls a group's value takes, as in (0, require)(…).
		while (isPunct(tokens[close + 1], "(")) close = argumentsOf(tokens, close + 1).close;
		const called = isPunct(tokens[open], "(") && tokens[open - 1]?.type === "name";
		return rendered(text, tokens, called ? chainStart(tokens, open - 1) : open, close + 1);
	}
	let start = at;
	for (;;) {
		const before = tokens[start - 1];
		if (
			before === undefined ||
			isPunct(before, ";") ||
			(before.type === "punct" && OPENERS.has(before.value)) ||
			(isPunct(before, "}") && blockAt(tokens, matchingOpener(tokens, start - 1)))
		)
			break;
		start =
			before.type === "punct" && CLOSERS.has(before.value)
				? matchingOpener(tokens, start - 1)
				: start - 1;
		if (start < 0) {
			start = 0;
			break;
		}
	}
	let end = at;
	while (end < tokens.length && !isPunct(tokens[end], ";") && !isPunct(tokens[end], "}")) {
		const token = tokens[end];
		end =
			token?.type === "punct" && OPENERS.has(token.value)
				? argumentsOf(tokens, end).close + 1
				: step(tokens, end);
	}
	return rendered(text, tokens, start, end);
}

// Whether the { at tokens[open] opens a block rather than an object: after a ), an arrow, else, try,
// finally or do, or where a statement starts.
function blockAt(tokens: readonly Token[], open: number): boolean {
	if (!isPunct(tokens[open], "{") || jsxBraces(tokens, open) || jsxBraces(tokens, open - 1)) {
		return false;
	}
	const before = tokens[open - 1];
	// After a ; in a loop's head no statement starts.
	const starts = startsStatement(tokens, open) && !isPunct(tokens[openerBefore(tokens, open)], "(");
	if (before === undefined || isPunct(before, ")") || starts) return true;
	if (isPunct(before, ">") && isPunct(tokens[open - 2], "=")) return true;
	if (["else", "try", "finally", "do"].some((word) => isName(before, word))) return true;
	// A function's body after its return type: f(x: T): U { … }.
	for (let k = open - 1; k >= 0 && k > open - 64; k--) {
		if (isPunct(tokens[k], ")") && bodyAfter(tokens, k) === open) return true;
	}
	return false;
}

// Whether the { at tokens[open] is a JSX expression's: it stands directly in an element, which reads as
// parentheses whose ) has no width.
function jsxBraces(tokens: readonly Token[], open: number): boolean {
	const element = openerBefore(tokens, open);
	if (!isPunct(tokens[open], "{") || !isPunct(tokens[element], "(")) return false;
	const close = tokens[argumentsOf(tokens, element).close];
	return close !== undefined && close.start === close.end;
}

// Whether the { at tokens[open] opens an object literal: a value may stand there, after a key's or a
// conditional's colon too, but not after a label's, a case's or a default's.
function objectAt(tokens: readonly Token[], open: number): boolean {
	if (!isPunct(tokens[open], "{") || blockAt(tokens, open)) return false;
	if (endsValue(tokens, open - 1)) return false;
	if (!isPunct(tokens[open - 1], ":")) return true;
	return branched(tokens, open - 1) || objectAt(tokens, openerBefore(tokens, open - 1));
}

// Whether the ( at tokens[open] opens a statement's head: after if, while, for, for await, with or
// switch where a statement may stand, not as the name of a method in a class's body or an object
// literal.
function statementHead(tokens: readonly Token[], open: number): boolean {
	const looped = isName(tokens[open - 1], "await") && isName(tokens[open - 2], "for");
	const word = tokens[looped ? open - 2 : open - 1];
	if (!STATEMENT_HEADS.has(word?.value ?? "") && !isName(word, "switch")) return false;
	const holder = openerBefore(tokens, open - 1);
	return !classBody(tokens, holder) && !objectAt(tokens, holder);
}

// The literals each name bound at the module's top level (no bracket open) by const NAME = <an
// argument that places a call> stands for; each such name's token goes in `at` when given.
function constants(
	tokens: readonly Token[],
	at?: Map<string, number>,
): ReadonlyMap<string, Shape["literals"]> {
	const bound = new Map<string, Shape["literals"]>();
	let depth = 0;
	for (let k = 0; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (token.type === "punct" && OPENERS.has(token.value)) depth++;
		else if (token.type === "punct" && CLOSERS.has(token.value)) depth--;
		else if (depth === 0 && isName(token, "const") && !memberDot(tokens, k - 1)) {
			// A declare const binds nothing when the file runs.
			if (isName(tokens[k - 1], "declare")) continue;
			for (let name = k + 1; tokens[name]?.type === "name"; ) {
				const equals = typed(tokens, name + 1);
				if (!isPunct(tokens[equals], "=")) break;
				const end = valueEnd(tokens, equals + 1);
				const shape = shapeOf(tokens, equals + 1, end);
				const declared = tokens[name]?.value ?? "";
				if (shape.placed && !bound.has(declared)) {
					bound.set(declared, shape.literals);
					at?.set(declared, name);
				}
				if (!isPunct(tokens[end], ",")) break;
				name = end + 1;
			}
		}
	}
	return bound;
}

// The places of a name in a token list, in order.
function placesOf(tokens: readonly Token[], name: string): readonly number[] {
	const places = PLACES.get(tokens) ?? namesOf(tokens);
	return places.get(name) ?? [];
}

const PLACES = new WeakMap<readonly Token[], ReadonlyMap<string, readonly number[]>>();
function namesOf(tokens: readonly Token[]): ReadonlyMap<string, readonly number[]> {
	const places = new Map<string, number[]>();
	for (const [at, token] of tokens.entries()) {
		if (token.type !== "name") continue;
		const known = places.get(token.value);
		if (known === undefined) places.set(token.value, [at]);
		else known.push(at);
	}
	PLACES.set(tokens, places);
	return places;
}

// The places a file binds a name, each a name token's index: a declaration's (a generator's, an
// enum's, a namespace's and a later declarator's with no value among them), a parameter's, a
// pattern's (a rest's too), a loop's or a catch's name, an import clause's, and an assignment's or
// update's target.
function bindingSites(tokens: readonly Token[], name: string): number[] {
	const { bare } = laterDeclarators(tokens);
	return placesOf(tokens, name).flatMap((k) =>
		!(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) &&
		!isPunct(tokens[k - 1], "#") &&
		!memberKey(tokens, k) &&
		(rebinds(tokens, k, true) ||
			writtenPast(tokens, k) ||
			imported(tokens, k) ||
			ownDeclaration(tokens, k) ||
			bare.has(k))
			? [k]
			: [],
	);
}

// Each place a module binds `name` (bindingSites), by offsets into its text: the name's own, whether
// const declares it there, and the span the binding holds in: its block, from the { to the }, for a
// parameter or a for or catch head's name from the ( to its body's }, or the whole text at the top
// level. A name read at an offset holds the binding of the innermost such span around it.
export interface Binding {
	readonly at: number;
	readonly constant: boolean;
	readonly scope: readonly [number, number];
}

export function bindingsOf(text: string, name: string): Binding[] {
	const { tokens } = scan(text, new Set());
	const span = (open: number, close: number): readonly [number, number] => [
		tokens[open]?.start ?? 0,
		tokens[close]?.end ?? text.length,
	];
	return bindingSites(tokens, name).map((site) => {
		let scope: readonly [number, number] = [0, text.length];
		for (let open = openerBefore(tokens, site); open >= 0; open = openerBefore(tokens, open)) {
			if (blockAt(tokens, open)) {
				scope = span(open, argumentsOf(tokens, open).close);
				break;
			}
			const body = isPunct(tokens[open], "(")
				? bodyOf(tokens, argumentsOf(tokens, open).close)
				: -1;
			if (body >= 0) {
				scope = span(open, argumentsOf(tokens, body).close);
				break;
			}
		}
		return { at: tokens[site]?.start ?? -1, constant: isName(tokens[site - 1], "const"), scope };
	});
}

// The { of the block that a ( … ) heads, tokens[close] its ): a function's body, after an arrow or a
// return type too, or a for, catch or other statement's block; -1 for an arrow's expression body,
// or where no block follows.
function bodyOf(tokens: readonly Token[], close: number): number {
	const typed = bodyAfter(tokens, close);
	const at = typed >= 0 ? typed : close + 1;
	const open = isPunct(tokens[at], "=") && isPunct(tokens[at + 1], ">") ? at + 2 : at;
	return isPunct(tokens[open], "{") ? open : -1;
}

// Whether the name at tokens[at] is the one a generator's declaration (function* name), an enum's
// or a namespace's (namespace or module, before its block or a dotted name's next part) binds.
function ownDeclaration(tokens: readonly Token[], at: number): boolean {
	const before = tokens[at - 1];
	if (isPunct(before, "*") && isName(tokens[at - 2], "function")) return true;
	if (isName(before, "enum")) return true;
	const space = isName(before, "namespace") || isName(before, "module");
	const body = isPunct(tokens[at + 1], "{") || isPunct(tokens[at + 1], ".");
	return space && body && !memberDot(tokens, at - 2);
}

// What a let, var, const or using declaration binds after its first declarator with neither a word
// nor an = beside it: the names with no value of their own (let a = 1, b;), and the names and patterns
// with a type and a value (let a = 1, b: T = 2;), a using's first among them, each with the
// declaration's word. Each stands by its first token's index, read once for each token list.
interface Later {
	readonly bare: ReadonlySet<number>;
	readonly typed: ReadonlyMap<number, string>;
}
const LATER_DECLARATORS = new WeakMap<readonly Token[], Later>();
function laterDeclarators(tokens: readonly Token[]): Later {
	const known = LATER_DECLARATORS.get(tokens);
	if (known !== undefined) return known;
	const bare = new Set<number>();
	const typed = new Map<number, string>();
	for (const [k, token] of tokens.entries()) {
		const using = isName(token, "using");
		const keyword = using || ["let", "var", "const"].some((word) => isName(token, word));
		if (!keyword || memberDot(tokens, k - 1)) continue;
		for (let at = k + 1; at < tokens.length; ) {
			const pattern = isPunct(tokens[at], "[") || isPunct(tokens[at], "{");
			const name = tokens[at]?.type === "name";
			const first = at === k + 1;
			if (first && !pattern && !name) break;
			let end = pattern ? argumentsOf(tokens, at).close + 1 : name ? at + 1 : at;
			if (isPunct(tokens[end], "!")) end++;
			const annotated = isPunct(tokens[end], ":");
			if (annotated) end = castEnd(tokens, end + 1);
			if (isPunct(tokens[end], "=")) {
				if (annotated && (!first || using)) typed.set(at, token.value);
				end = valueEnd(tokens, end + 1);
			} else if (name && !first) bare.add(at);
			// What follows a comma in a value's type arguments (new Map<string, number>()) is no
			// declarator: the value goes on.
			if (!first) end = valueEnd(tokens, end);
			if (!isPunct(tokens[end], ",")) break;
			at = end + 1;
		}
	}
	const found = { bare, typed };
	LATER_DECLARATORS.set(tokens, found);
	return found;
}

// The word of the declaration that binds the name or pattern at tokens[at] by a later declarator with
// a type and a value (laterDeclarators); undefined for any other.
function typedLater(tokens: readonly Token[], at: number): string | undefined {
	return laterDeclarators(tokens).typed.get(at);
}

// Whether the name at tokens[at] is the whole key of a member read through brackets (x[name]),
// which reads the name: a write of the member binds nothing.
function memberKey(tokens: readonly Token[], at: number): boolean {
	const open = at - 1;
	return isPunct(tokens[open], "[") && isPunct(tokens[at + 1], "]") && memberBracket(tokens, open);
}

// Past a declared name's type annotation, from tokens[at]: the = after it, or tokens[at] itself.
function typed(tokens: readonly Token[], at: number): number {
	if (!isPunct(tokens[at], ":")) return at;
	const equals = topLevel(
		tokens,
		at + 1,
		tokens.length,
		(token, k) =>
			isPunct(token, ";") ||
			(isPunct(token, "=") && !isPunct(tokens[k + 1], ">") && !isPunct(tokens[k + 1], "=")),
	);
	return equals < 0 ? tokens.length : equals;
}

// Where a declared value from tokens[from] ends: at a ; or , at its own level, at a bracket it
// doesn't open, or at a line that starts after a whole value and doesn't go on with in or instanceof.
function valueEnd(tokens: readonly Token[], from: number): number {
	let depth = 0;
	for (let k = from; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (token.type === "punct" && OPENERS.has(token.value)) depth++;
		else if (token.type === "punct" && CLOSERS.has(token.value)) {
			if (depth === 0) return k;
			depth--;
		} else if (depth === 0 && (isPunct(token, ";") || isPunct(token, ","))) return k;
		else if (depth === 0 && k > from && token.line && token.type !== "punct") {
			const goesOn = isName(token, "in") || isName(token, "instanceof");
			if (!goesOn && endsValue(tokens, k - 1)) return k;
		}
	}
	return tokens.length;
}

// A relative or absolute path, in either slash.
const PATHED = /^(?:\.\.?(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/;
// The kinds that load nothing when code runs: types, directives, a glob's pattern and any other
// literal.
const UNLOADED: ReadonlySet<string> = new Set([
	...["type", "jsdoc", "declare", "reference-path", "reference-types", "glob", "other"],
]);

// Whether a thread start's options, tokens[start, end), are an object literal that holds eval: true,
// which makes its first argument code to run, not a file.
function evalOption(tokens: readonly Token[], start: number, end: number): boolean {
	if (!isPunct(tokens[start], "{") || !isPunct(tokens[end - 1], "}")) return false;
	const entry = topLevel(tokens, start + 1, end - 1, (token, at) => {
		const key = isName(token, "eval") || (token.type === "string" && token.value === "eval");
		return key && isPunct(tokens[at + 1], ":") && isName(tokens[at + 2], "true");
	});
	const after = tokens[entry + 3];
	return entry >= 0 && (isPunct(after, ",") || entry + 3 === end - 1);
}

// Whether a thread start's options, tokens[start, end), are options optionLiteral reads (no spread,
// computed key, accessor, method or __proto__ key) that set nothing the thread loads or runs first:
// no execArgv or env key.
function threadOptions(tokens: readonly Token[], start: number, end: number): boolean {
	const open = optionLiteral(tokens, start, end);
	if (open < 0) return false;
	return argumentsOf(tokens, open).args.every(([from]) => {
		const key = tokens[from];
		if (key === undefined || key.type === "punct") return false;
		return !["execArgv", "env"].includes(key.value);
	});
}

// Whether tokens[start, end) is one import(…) call.
function importCall(tokens: readonly Token[], start: number, end: number): boolean {
	if (!isName(tokens[start], IMPORT) || !isPunct(tokens[start + 1], "(")) return false;
	return argumentsOf(tokens, start + 1).close === end - 1;
}

// Whether the Vitest mock call whose ( is tokens[open] may load the file Vitest finds in a
// __mocks__ folder in place of the module it names: importMock always, and mock and doMock unless
// their second argument is a function written in place (a factory) or the options { spy: true }.
function mockedFile(
	tokens: readonly Token[],
	open: number,
	args: readonly (readonly [number, number])[],
): boolean {
	const name = tokens[calleeEnd(tokens, open)]?.value;
	if (name === "importMock") return true;
	if (name !== "mock" && name !== "doMock") return false;
	const second = args[1];
	if (second === undefined) return true;
	return !functionAt(tokens, second[0], second[1]) && !spyOnly(tokens, second[0], second[1]);
}

// Whether tokens[start, end) is one function written in place: an arrow or a function expression,
// async or not.
function functionAt(tokens: readonly Token[], start: number, end: number): boolean {
	let k = isName(tokens[start], "async") ? start + 1 : start;
	const expression = isName(tokens[k], "function");
	if (expression) {
		k++;
		if (isPunct(tokens[k], "*")) k++;
		if (tokens[k]?.type === "name") k++;
	}
	let close: number;
	if (isPunct(tokens[k], "(")) close = argumentsOf(tokens, k).close;
	else if (!expression && tokens[k]?.type === "name") close = k;
	else return false;
	const typed = bodyAfter(tokens, close);
	const body = typed >= 0 ? typed : close + 1;
	if (expression) return isPunct(tokens[body], "{") && argumentsOf(tokens, body).close === end - 1;
	return isPunct(tokens[body], "=") && isPunct(tokens[body + 1], ">") && body + 2 < end;
}

// Whether tokens[start, end) is the object literal { spy: true }.
function spyOnly(tokens: readonly Token[], start: number, end: number): boolean {
	const last = isPunct(tokens[end - 2], ",") ? end - 2 : end - 1;
	return (
		last === start + 4 &&
		isPunct(tokens[start], "{") &&
		isName(tokens[start + 1], "spy") &&
		isPunct(tokens[start + 2], ":") &&
		isName(tokens[start + 3], "true") &&
		isPunct(tokens[end - 1], "}")
	);
}

// What the mock factory written at tokens[start, end) does with its first parameter, which Vitest
// hands a function that loads the mocked module: the calls of it whose value the factory uses, each
// by its name's index, and whether it uses the parameter in any other way. A call whose value the
// factory gives back, whole or spread into the object it gives back, is neither: the mocked module
// then holds the module's own members, whose calls are read where its importers make them.
function originalUses(
	tokens: readonly Token[],
	start: number,
	end: number,
): { readonly calls: readonly number[]; readonly other: boolean } {
	let params = isName(tokens[start], "async") ? start + 1 : start;
	const expression = isName(tokens[params], "function");
	while (expression && !isPunct(tokens[params], "(")) params++;
	const { args, close } = isPunct(tokens[params], "(")
		? argumentsOf(tokens, params)
		: { args: [[params, params + 1] as const], close: params };
	const [at = -1, to = -1] = args.find(([from]) => !isName(tokens[from], "this")) ?? [];
	const marks = [":", "?", "="].some((mark) => isPunct(tokens[at + 1], mark));
	const name = to === at + 1 || marks ? tokens[at] : undefined;
	const named = (k: number): boolean => name?.type === "name" && isName(tokens[k], name.value);
	// The ) of a call of the parameter at tokens[k]; -1 for any other use.
	const calledTo = (k: number): number => {
		const open = named(k) && !isName(tokens[k - 1], "new") ? callAfter(tokens, k) : -1;
		const call = argumentsOf(tokens, open);
		return open >= 0 && call.args.length === 0 ? call.close : -1;
	};
	const given = new Set<number>();
	const give = (from: number, last: number): void => {
		let [s, e] = valueWithin(tokens, from, last);
		while (isName(tokens[s], "await")) [s, e] = valueWithin(tokens, s + 1, e);
		if (calledTo(s) === e) given.add(s);
	};
	const typed = bodyAfter(tokens, close);
	const after = typed >= 0 ? typed : close + 1;
	const body = isPunct(tokens[after], "=") ? after + 2 : after;
	const values: (readonly [number, number])[] = [];
	if (!isPunct(tokens[body], "{")) values.push([body, end]);
	for (let k = body + 1; k < end; k++) {
		const own = isName(tokens[k], "return") && openerBefore(tokens, k) === body;
		if (own && isPunct(tokens[body], "{")) values.push([k + 1, valueEnd(tokens, k + 1)]);
	}
	for (const [from, past] of values) {
		give(from, past - 1);
		const [open, last] = valueWithin(tokens, from, past - 1);
		if (!isPunct(tokens[open], "{") || argumentsOf(tokens, open).close !== last) continue;
		for (const [s, e] of argumentsOf(tokens, open).args) {
			if (isPunct(tokens[s], ".") && isPunct(tokens[s + 2], ".")) give(s + 3, e - 1);
		}
	}
	const calls: number[] = [];
	let other = at >= 0 && name?.type !== "name";
	for (let k = start; k < end; k++) {
		const member = isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".");
		if (expression && isName(tokens[k], "arguments") && !member) other = true;
		if (k === at || !named(k) || member) continue;
		if (isPunct(tokens[k + 1], ":") && keyed(tokens, k)) continue;
		if (calledTo(k) < 0 || rebinds(tokens, k)) other = true;
		else if (!given.has(k)) calls.push(k);
	}
	return { calls, other };
}

// The tokens with the load that Vitest hands each mock factory written out, so that every reader
// reads it as the load it is: a call of the factory's first parameter as vi.importActual of the
// module the mock names, and, where the factory uses the parameter in any other way, that load
// handed on beside the factory. A built-in that can start no code is left as it is written. A token
// put in stands nowhere in the text: its start is -1.
function originalLoads(
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): readonly Token[] {
	// The ranges of tokens to copy in before a token; the parameters' names that are called, and the
	// mock calls' own, which a copy of the call reads as importActual.
	const puts = new Map<number, readonly (readonly [number, number])[]>();
	const loads = new Set<number>();
	const callees = new Set<number>();
	for (const [open, token] of tokens.entries()) {
		const callee = isPunct(token, "(") ? calleeEnd(tokens, open) : -1;
		if (!isName(tokens[callee], "mock") && !isName(tokens[callee], "doMock")) continue;
		const call = callAt(tokens, open, names);
		const { args, close } = argumentsOf(tokens, open);
		const [first, factory] = args;
		if (call?.kind !== "mock" || first === undefined || factory === undefined) continue;
		if (!functionAt(tokens, factory[0], factory[1])) continue;
		const imports = importCall(tokens, first[0], first[1]);
		const module = imports ? argumentsOf(tokens, first[0] + 1).args[0] : first;
		if (module === undefined) continue;
		const builtin = builtinOf(found[tokens[module[0]]?.literal ?? -1]?.value ?? "");
		if (builtin !== null && !LOADING_BUILTINS.has(builtin)) continue;
		const { calls, other } = originalUses(tokens, factory[0], factory[1]);
		for (const at of calls) {
			loads.add(at);
			puts.set(at, [[call.start, callee]]);
			puts.set(argumentsOf(tokens, callAfter(tokens, at)).close, [module]);
		}
		if (!other) continue;
		callees.add(callee);
		const comma = [first[1], first[1] + 1] as const;
		puts.set(factory[1], [comma, [call.start, open + 1], module, [close, close + 1]]);
	}
	if (puts.size === 0) return tokens;
	const out: Token[] = [];
	const moved: number[] = [];
	for (const [k, token] of tokens.entries()) {
		let line = token.line;
		for (const [from, to] of puts.get(k) ?? []) {
			const shift = out.length - from;
			for (const [n, copied] of tokens.slice(from, to).entries()) {
				const value = callees.has(from + n) ? "importActual" : copied.value;
				const after = copied.after > 0 ? copied.after + shift : copied.after;
				out.push({ ...copied, value, after, line, start: -1, end: -1 });
				line = false;
			}
		}
		moved.push(out.length);
		out.push(loads.has(k) ? { ...token, value: "importActual", line } : { ...token });
	}
	// The place after a string is the one past its last token, wherever that went.
	for (const at of moved) {
		const token = out[at];
		if (token !== undefined && token.after > 0) token.after = (moved[token.after - 1] ?? at) + 1;
	}
	return out;
}

// tokens[start, end) as written, joined by one space; a template counts as one, and a token
// originalLoads puts in as none.
function rendered(text: string, tokens: readonly Token[], start: number, end: number): string {
	const pieces: string[] = [];
	for (let k = start; k < end && k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token !== undefined && token.start >= 0) pieces.push(text.slice(token.start, token.end));
	}
	return pieces.join(" ");
}

// A module augmentation's or ambient module's name: declare module "<name>", or module "<name>" at
// a statement's start, which only a declaration file holds.
function ambientName(tokens: readonly Token[], at: number): boolean {
	const keyword = tokens[at - 1];
	if (!isName(keyword, "module") || memberDot(tokens, at - 2)) return false;
	const before = tokens[at - 2];
	if (before === undefined || keyword?.line === true || isName(before, "declare")) return true;
	return (
		isPunct(before, ";") || isPunct(before, "{") || isPunct(before, "}") || isName(before, "export")
	);
}

// An import or export keyword that starts a declaration: not import(…), import.meta or x.import.
function startsDeclaration(tokens: readonly Token[], at: number): boolean {
	if (memberDot(tokens, at - 1)) return false;
	if (!isName(tokens[at], IMPORT)) return true;
	return !isPunct(tokens[at + 1], "(") && !isPunct(tokens[at + 1], ".");
}

// The most readings of a module's unsettled places (scan's) the scanner compares; past them it
// reads the module as one it can't read.
const READINGS = 64;

// A module's literals, each with its kind, the loading calls it can't place, and whether its text
// ends open. The loading calls are read first, so their literals take the call's kind. A module
// whose unsettled places read another way give another result is one the scanner can't read, as one
// that ends open is. A slash after }, ), ], ++ or --, read as a regular expression, or from which
// one could be read, is a use it can't read (scan's slashes).
export function scanModule(text: string, options: ModuleOptions = {}): ScannedModule {
	const readModule = (text: string, flips: ReadonlySet<number>) =>
		moduleReading(text, flips, options);
	const first = readModule(text, new Set());
	const same = (other: ScannedModule): boolean => sameResult(first.read, other);
	return settled(text, first, readModule, same) ? first.read : { ...first.read, open: true };
}

// Whether every reading of text's unsettled places, each way and in every combination up to
// READINGS of them, gives what `first` gives.
function settled<T>(
	text: string,
	first: { readonly read: T; readonly points: readonly number[] },
	read: (
		text: string,
		flips: ReadonlySet<number>,
	) => { readonly read: T; readonly points: readonly number[] },
	same: (other: T) => boolean,
): boolean {
	const seen = new Set<string>();
	const queue: (readonly number[])[] = first.points.map((point) => [point]);
	for (let flips = queue.shift(); flips !== undefined; flips = queue.shift()) {
		const key = [...flips].sort((a, b) => a - b).join(",");
		if (seen.has(key)) continue;
		seen.add(key);
		if (seen.size > READINGS) return false;
		const other = read(text, new Set(flips));
		if (!same(other.read)) return false;
		for (const point of other.points) if (!flips.includes(point)) queue.push([...flips, point]);
	}
	return true;
}

// Whether two readings of a module, or of a runner config, agree in every field of their result,
// each of which the gate may read.
function sameResult<T extends ScannedModule | RunnerSettings>(a: T, b: T): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

// scanModule's reading with the unsettled places in `flips` read the other way, and the places it
// found.
function moduleReading(
	text: string,
	flips: ReadonlySet<number>,
	options: ModuleOptions,
): { readonly read: ScannedModule; readonly points: readonly number[] } {
	const scanned = jsxScan(text, flips, options);
	const { found, open, directives, points, slashes } = scanned;
	const written = aliases(scanned.tokens, found, options.esm === true);
	const tokens = originalLoads(scanned.tokens, found, written);
	const names = tokens === scanned.tokens ? written : aliases(tokens, found, options.esm === true);
	const bound = constants(tokens);
	const loaded = new Map<number, LiteralKind>();
	// The url values a loading call loads, by the call's kind.
	const vias = new Map<number, LiteralKind>();
	const take = (at: number, kind: LiteralKind): void => {
		if (!loaded.has(at)) loaded.set(at, kind);
	};
	const unplaced: Unplaced[] = [];
	const whyOf = (shape: Shape): UnplacedWhy => schemeWhy(tokens, found, shape);
	// The literals of the code a thread start runs, after the literal that holds it.
	const evaluated = new Map<number, readonly Literal[]>();
	let inner = false;
	for (const [paren, token] of tokens.entries()) {
		if (!isPunct(token, "(")) continue;
		const call = callAt(tokens, paren, names);
		// A load originalLoads wrote out names what its mock does, which is read there.
		if (call === null || (tokens[call.start]?.start ?? 0) < 0) continue;
		if (call.kind === "url") {
			for (const { at } of madeUrl(tokens, call.start)?.shape.literals ?? []) take(at, "url");
			continue;
		}
		const { args, close } = argumentsOf(tokens, paren);
		const first = args[0];
		if (args.length > 1 && call.loads && RESOLVED_ALONE.has(call.kind)) {
			const written = rendered(text, tokens, call.start, close + 1);
			unplaced.push({ call: call.kind, why: "second-argument", tokens: written });
		}
		if (call.kind === "mock" && mockedFile(tokens, paren, args)) {
			const written = rendered(text, tokens, call.start, close + 1);
			unplaced.push({ call: call.kind, why: "mocked", tokens: written });
		}
		// A mock path whose folder part steps up: where Vite can't resolve it, Vitest's mocker joins
		// it, .. and all, onto the root's __mocks__ folder and loads a file of its base name there.
		const literal = first !== undefined && first[1] === first[0] + 1 ? tokens[first[0]] : undefined;
		const named = literal?.type === "string" ? (found[literal.literal]?.value ?? "") : "";
		if (call.kind === "mock" && named.split(/[\\/]/).slice(0, -1).includes("..")) {
			const written = rendered(text, tokens, call.start, close + 1);
			unplaced.push({ call: call.kind, why: "mocked", tokens: written });
		}
		// vi.mock(import("./x"), …): the import is a loading call of its own.
		if (call.kind === "mock" && first !== undefined && importCall(tokens, first[0], first[1]))
			continue;
		const shape = first === undefined ? COMPUTED : shapeOf(tokens, first[0], first[1]);
		if (call.kind === "worker") {
			const options = args[1];
			const code = options !== undefined && evalOption(tokens, options[0], options[1]);
			// The thread's own Node arguments and environment run code before its entry, execArgv: []
			// among them, which makes it read the process's NODE_OPTIONS again.
			if (options !== undefined && !threadOptions(tokens, options[0], options[1])) {
				const written = rendered(text, tokens, call.start, close + 1);
				unplaced.push({ call: call.kind, why: "unread", tokens: written });
			}
			for (const { at, url } of shape.literals) {
				const literal = tokens[at]?.literal ?? -1;
				if (url) {
					take(at, "url");
					vias.set(at, call.kind);
				} else if (code) {
					// The code runs as a module would, so the module reader reads it; a relative or
					// absolute literal it loads resolves from the process's working folder, not this one.
					const scan = scanModule(found[literal]?.value ?? "");
					evaluated.set(literal, scan.literals);
					unplaced.push(...scan.unplaced);
					inner ||= scan.open;
					const loaded = scan.literals.filter(
						({ kind, value }) => !UNLOADED.has(kind) && PATHED.test(value),
					);
					if (loaded.length > 0) {
						const written = rendered(text, tokens, call.start, close + 1);
						unplaced.push({ call: call.kind, why: "other-base", tokens: written });
					}
				} else if (step(tokens, at) === at + 1) take(at, "worker");
			}
			if (!shape.placed) {
				const written = rendered(text, tokens, call.start, close + 1);
				unplaced.push({ call: call.kind, why: whyOf(shape), tokens: written });
			}
			continue;
		}
		for (const { at, url } of shape.literals) take(at, url ? "url" : call.kind);
		for (const { at, url } of shape.literals) if (url && call.loads) vias.set(at, call.kind);
		// A literal that starts the argument keeps the call's kind, whatever follows it.
		if (first !== undefined && tokens[first[0]]?.type === "string") take(first[0], call.kind);
		// From another base, a relative or absolute literal names a file the reader can't place.
		const own = [
			...shape.literals.filter(({ url }) => !url).map(({ at }) => at),
			...(first !== undefined && tokens[first[0]]?.type === "string" ? [first[0]] : []),
		];
		const pathed = own.some((at) => PATHED.test(found[tokens[at]?.literal ?? -1]?.value ?? ""));
		if (!call.module && call.loads && pathed) {
			const written = rendered(text, tokens, call.start, close + 1);
			unplaced.push({ call: call.kind, why: "other-base", tokens: written });
		}
		if (shape.placed || !call.loads) continue;
		// A top-level constant loaded by name: its literals are checked too, and the call stays unplaced.
		const name = first !== undefined && first[1] === first[0] + 1 ? tokens[first[0]] : undefined;
		const constant = name?.type === "name" ? bound.get(name.value) : undefined;
		for (const { at, url } of constant ?? []) take(at, url ? "url" : call.kind);
		unplaced.push({
			call: call.kind,
			why: whyOf(shape),
			tokens: rendered(text, tokens, call.start, close + 1),
		});
	}
	let declaration = -1;
	for (const [at, token] of tokens.entries()) {
		if (isName(token, IMPORT) || isName(token, "export")) {
			if (startsDeclaration(tokens, at)) declaration = at;
		} else if (isPunct(token, ";")) {
			declaration = -1;
		} else if (token.type === "string" && token.start >= 0) {
			const declared = declaration < 0 ? null : declarationKind(tokens, declaration, at);
			if (declared !== null) declaration = -1;
			const entry = found[token.literal];
			if (entry === undefined) continue;
			if (declared === null && ambientName(tokens, at)) entry.kind = "declare";
			else
				entry.kind = declared ?? (globPattern(tokens, at) ? "glob" : (loaded.get(at) ?? "other"));
			const via = entry.kind === "url" ? vias.get(at) : undefined;
			if (via !== undefined) entry.via = via;
		}
	}
	// A child's or a fork's placed script runs as code, as a thread's entry does: its URL is a load.
	const scripts = new Set<number>();
	const children = childUses(text, tokens, found, names, scripts, options.runners);
	for (const at of scripts) {
		const entry = found[tokens[at]?.literal ?? -1];
		if (entry?.kind === "url" && entry.via === undefined) entry.via = "worker";
	}
	const read = found.flatMap(({ value, kind, computed, via }, at): Literal[] => [
		{
			value,
			kind: kind ?? "other",
			...(computed === true ? { computed } : {}),
			...(via === undefined ? {} : { via }),
		},
		...(evaluated.get(at) ?? []),
	]);
	const prototypes = prototypeWrites(text, tokens, found, names);
	const earlier = [
		...unplaced,
		...valueUses(text, tokens, found, names),
		...nodeModuleNames(text, tokens),
		...runnerUses(text, tokens, found),
		...globalWrites(text, tokens, names),
		...metaUses(text, tokens),
		...loaderUses(text, tokens, found),
		...codeUses(text, tokens, found),
		...children,
		...runnerCalls(text, tokens, found, names, options),
		...environmentWrites(text, tokens, found, names),
		...thisUses(text, tokens, found, names, options.esm === false),
	];
	const reported = [
		...earlier,
		// A prototype's use another rule reports already, by its name and tokens, is reported once.
		...prototypes.items.filter(
			(item) => !earlier.some(({ call, tokens }) => call === item.call && tokens === item.tokens),
		),
		...reexports(text, tokens, found),
		...environmentNames(text),
	];
	// A built-in's or Vite's use another rule reports already, by its name and tokens, is reported
	// once.
	const builtins = [
		...builtinRefusals(text, tokens, found, names),
		...viteUses(text, tokens, found),
	].filter(
		(item) => !reported.some(({ call, tokens }) => call === item.call && tokens === item.tokens),
	);
	return {
		read: {
			literals: read,
			unplaced: [
				...reported,
				...builtins,
				...directives,
				...slashes.map((at) => slashUse(text, at)),
			],
			classUses: prototypes.classUses,
			classExports: prototypes.exports,
			open: open || inner,
		},
		points,
	};
}

export function literals(text: string, options: ModuleOptions = {}): Literal[] {
	return [...scanModule(text, options).literals];
}

// What a module loads or resolves when it runs, or what tsc reads for it: every kind but type,
// jsdoc and declare (types only), glob (a pattern, not a specifier) and other.
export function runtimeSpecifiers(text: string): Literal[] {
	const types = ["type", "jsdoc", "declare", "glob", "other"];
	return literals(text).filter(({ kind }) => !types.includes(kind));
}

// --- runner configs ---

// The keys whose values Vitest or Vite loads, runs or walks as files: setup files, test and source
// globs, projects, the Node arguments of the processes that run tests, a build's entries, the
// modules LOADED_KEYS names, the type checker Vitest runs as a program (typecheck.checker), a
// coverage reporter, a custom pool and the browser tester's page (browser.testerHtmlPath).
export const MODULE_KEYS: ReadonlySet<string> = new Set([
	"setupFiles",
	"globalSetup",
	"include",
	"includeSource",
	"projects",
	"workspace",
	"execArgv",
	"input",
	"entry",
	...["environment", "runner", "snapshotSerializers", "snapshotEnvironment", "diff"],
	...["customProviderModule", "vcsProvider", "sdkPath", "reporters"],
	...["checker", "reporter", "pool", "testerHtmlPath"],
]);

// The module keys whose value Vitest loads as a module it resolves from the root: setup and global
// setup files, the test environment, the runner, snapshot serializers and environment, diff
// options, a custom coverage provider, a VCS provider, an OpenTelemetry SDK, and reporters, which it
// resolves with the root folder as the importer, from the root's parent.
export const LOADED_KEYS: ReadonlySet<string> = new Set([
	...["setupFiles", "globalSetup", "environment", "runner", "snapshotSerializers"],
	...["snapshotEnvironment", "diff", "customProviderModule", "vcsProvider", "sdkPath", "reporters"],
]);

// The keys a runner config may set only as the reviewed table names: Vitest's file module cache,
// which the shared factory turns off, and its folder, whose cached transforms it runs in place of
// the modules they stand for; test.dir, which moves where Vitest finds test files and the scans
// don't; execArgv and env, in every form, the Node arguments and the environment each test process
// starts with, which may make Node or the system's loader load a file first (NODE_OPTIONS,
// LD_PRELOAD, PATH and the like); the JSX import source and tsconfig paths, by which Vite resolves
// imports through files no check here reads; and the transform options of oxc, esbuild and the
// dependency optimizer, and inject wherever it is set, by which a transform adds an import of a
// module to every module it takes.
const UNREAD_KEYS = new Set([
	...["fsModuleCache", "fsModuleCachePath", "dir"],
	...["execArgv", "env"],
	...["importSource", "jsxImportSource", "tsconfigPaths"],
	...["oxc", "esbuild", "esbuildOptions", "inject"],
]);

// The keys of test.typecheck by which Vitest runs tsc on a project no check here reads, beside
// the checker it runs (a module key): enabled and only, which start it, tsconfig, and build, which
// makes it build the project's references. A config may set typecheck only to false or one object
// literal, which holds none of them, no spread and no prototype; and no member of these names is
// set anywhere, whose object may be typecheck's, reached another way.
const TYPECHECK_KEYS: ReadonlySet<string> = new Set(["enabled", "only", "tsconfig", "build"]);

export interface RunnerSettings {
	// Each key the text sets: a name or string right after { or , at a {'s own level and followed by
	// :, a computed string key, a shorthand property or method there, and a member it assigns,
	// updates or deletes, or sets as a target of an assignment pattern or a for-in or for-of head.
	readonly keys: readonly string[];
	// Each string a module key's value holds, through arrays, conditionals and casts, and the
	// literals of a top-level constant the value names; computed as Literal's.
	readonly values: readonly {
		readonly key: string;
		readonly value: string;
		readonly computed?: boolean;
	}[];
	// The module keys whose value isn't placed: one string, an array or conditional of placed
	// values, or true, false, null, undefined or a number; each key the scanner can't read; each
	// redirecting name (REDIRECTING_NAMES) where it stands but as a key, template substitutions'
	// code included; each of UNSEEN_SETTERS wherever it stands, as a name or a string, and
	// JSON.parse, Object.create, or JSON or Object read otherwise than through a named member, which
	// set keys no key reader sees; and each folder key whose value is no literal.
	readonly unplaced: readonly Unplaced[];
	// Each folder key's literal value: a string, or true or false.
	readonly folders: readonly { readonly key: string; readonly value: string | boolean }[];
	// The keys whose object the text hands on: returned, exported, spread, passed to a call but
	// JSON.stringify, or bound to a name it hands on so.
	readonly handed: readonly string[];
	// As ScannedModule's.
	readonly open: boolean;
}

// The names that redirect or add imports or values these checks don't follow, wherever a runner
// config or a module it loads names them: Vite's and Vitest's alias, moduleDirectories,
// extensions, mainFields, jsxInject and define, and Vitest's resolveSnapshotPath, which moves the
// snapshot file it runs with each test file.
// The plugin hooks Vite and Rollup call with every module a run loads, its config or its build, and
// the server and Vitest hooks handed a loader: each can add an import, return code that imports
// another module, move a module to another file or change the config, at run time, with no key a
// reader sees.
export const PLUGIN_HOOKS: ReadonlySet<string> = new Set([
	...["options", "buildStart", "resolveId", "load", "transform", "moduleParsed", "buildEnd"],
	...["closeBundle", "renderStart", "renderChunk", "generateBundle", "writeBundle", "banner"],
	...["footer", "intro", "outro", "augmentChunkHash", "resolveDynamicImport", "resolveFileUrl"],
	...["resolveImportMeta", "renderDynamicImport", "renderError", "outputOptions", "watchChange"],
	...["closeWatcher", "onLog", "shouldTransformCachedModule", "config", "configResolved"],
	...["configEnvironment", "configureServer", "configurePreviewServer", "transformIndexHtml"],
	...["handleHotUpdate", "hotUpdate", "applyToEnvironment", "configureVitest"],
]);
export const REDIRECTING_NAMES: ReadonlySet<string> = new Set([
	...["alias", "moduleDirectories", "extensions", "mainFields", "jsxInject", "define"],
	"resolveSnapshotPath",
]);
// The names that set an object's key with no key a reader sees where it is set: Reflect's calls,
// Object's defineProperty, defineProperties, fromEntries and groupBy, and Object's assign, whose
// target may be any object the text reaches; setPrototypeOf, whose object then has its prototype's
// keys; and __defineGetter__ and __defineSetter__.
const UNSEEN_SETTERS = new Set([
	...["Reflect", "defineProperty", "defineProperties", "fromEntries", "assign"],
	"groupBy",
	"setPrototypeOf",
	...["__defineGetter__", "__defineSetter__"],
]);
// The objects whose env a runner config or a module it imports may read: process's and import.meta's.
const OWN_ENVIRONMENTS = new Set([
	"process",
	"globalThis . process",
	"global . process",
	"import . meta",
]);
// Whether an envPrefix value, tokens[start, end), is Vite's own: the string literal VITE_, alone or
// as an array's one item. Vite puts each value an .env file sets under one of the prefixes in the
// test processes' environment, and a prefix such as NODE_, or an empty one, takes NODE_OPTIONS in.
function vitePrefix(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
): boolean {
	const array = isPunct(tokens[start], "[") && argumentsOf(tokens, start).close === end - 1;
	const items = array ? argumentsOf(tokens, start).args : [[start, end] as const];
	const vite = ([from, to]: readonly [number, number]): boolean =>
		tokens[from]?.type === "string" &&
		step(tokens, from) === to &&
		wordAt(tokens, found, from) === "VITE_";
	return items.length === 1 && items.every(vite);
}

// Whether a mode, tokens[start, end), is a literal that names no path: a string without a path
// separator or .., a number, or true, false, null or undefined (a file mode an fs call in a module
// the config imports is given, among them). Vite joins .env.<mode> onto envDir, so any other mode
// could read another file of the checkout.
function plainMode(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
): boolean {
	const only = step(tokens, start) === end ? tokens[start] : undefined;
	if (only?.type === "value" && /^\.?\d/.test(only.value)) return true;
	if (only?.type === "name" && KEYWORD_VALUES.has(only.value)) return true;
	const value = only?.type === "string" ? wordAt(tokens, found, start) : null;
	return value !== null && !/[\\/]|\.\./.test(value);
}

// The keys whose value names a folder Vite writes, copies or reads files from: build.outDir and
// emptyOutDir, publicDir, css.postcss and envDir.
export const FOLDER_KEYS: ReadonlySet<string> = new Set([
	...["outDir", "emptyOutDir", "publicDir", "postcss", "envDir"],
]);

const PLACED_NONE: Shape = { literals: [], placed: true, why: "computed" };
const both = (a: Shape, b: Shape): Shape => ({
	literals: [...a.literals, ...b.literals],
	placed: a.placed && b.placed,
	why: a.placed ? b.why : a.why,
});
const KEYWORD_VALUES = new Set(["true", "false", "null", "undefined"]);

// A runner-config value's shape: what shapeOf places, an array of placed values, a conditional of
// them, or true, false, null, undefined or a number. A name gives the literals of the top-level
// constant it names, and stays unplaced.
function valueShape(
	tokens: readonly Token[],
	bound: ReadonlyMap<string, Shape["literals"]>,
	start: number,
	end: number,
): Shape {
	let from = start;
	let to = end;
	for (; isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to - 1; to--) from++;
	if (from >= to) return COMPUTED;
	const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
	const colon = question < 0 ? -1 : colonOf(tokens, question, to);
	if (colon > question) {
		return both(
			valueShape(tokens, bound, question + 1, colon),
			valueShape(tokens, bound, colon + 1, to),
		);
	}
	if (question >= from) return COMPUTED;
	const cast = topLevel(
		tokens,
		from,
		to,
		(token, at) =>
			at > from &&
			(isName(token, "as") || isName(token, "satisfies")) &&
			!memberDot(tokens, at - 1),
	);
	if (cast > from) return valueShape(tokens, bound, from, cast);
	if (isPunct(tokens[from], "[")) {
		const { args, close } = argumentsOf(tokens, from);
		if (close === to - 1) {
			return args.reduce<Shape>(
				(shape, [a, b]) => both(shape, valueShape(tokens, bound, a, b)),
				PLACED_NONE,
			);
		}
	}
	const only = to === from + 1 ? tokens[from] : undefined;
	if (only?.type === "name" && KEYWORD_VALUES.has(only.value)) return PLACED_NONE;
	if (only?.type === "value" && /^\.?\d/.test(only.value)) return PLACED_NONE;
	if (only?.type === "name")
		return { literals: bound.get(only.value) ?? [], placed: false, why: "computed" };
	return shapeOf(tokens, from, to);
}

// A template whose fixed text starts with a scheme names a module by URL, whatever its
// substitutions: a data: module can import any file. The URL parser reads the scheme past C0
// controls and spaces at either end, and with every tab and line break taken out.
function schemeWhy(tokens: readonly Token[], found: readonly Scanned[], shape: Shape): UnplacedWhy {
	const scheme = shape.literals.some(
		({ at }) =>
			step(tokens, at) > at + 1 &&
			SCHEME.test(schemeText(found[tokens[at]?.literal ?? -1]?.value ?? "")),
	);
	return scheme ? "scheme" : shape.why;
}

const schemeText = (value: string): string => urlValue(value).replace(/[\t\n\r]/g, "");

// Whether tokens[at] starts an assignment's operator: =, or ||=, &&= or ??=, which set a member
// too; not ==, === or =>.
function assigns(tokens: readonly Token[], at: number): boolean {
	const next = tokens[at + 1];
	if (isPunct(tokens[at], "=")) return !isPunct(next, "=") && !isPunct(next, ">");
	const logical = ["|", "&", "?"].find((mark) => isPunct(tokens[at], mark));
	if (logical === undefined || !isPunct(next, logical)) return false;
	return isPunct(tokens[at + 2], "=") && !isPunct(tokens[at + 3], "=");
}

// Whether the member that ends at tokens[end], its name or its brackets' ], is what a delete takes.
function deleted(tokens: readonly Token[], end: number): boolean {
	return writeOf(tokens, end)?.kind === "deleted";
}

// Whether the [ at tokens[at] reads a member of the value before it, rather than starting an array
// or a pattern, or ending an array type (string[]), which holds nothing. The } before it may end an
// object, a function or a class as well as a block, and counts with `wide` alone, for the readers
// that must miss no member.
function memberBracket(tokens: readonly Token[], at: number, wide = false): boolean {
	const before = tokens[at - 1];
	if (before?.type === "name" && ["const", "let", "var"].includes(before.value)) return false;
	// A postfix ++ or -- ends its statement before a [ on the next line.
	if (isPunct(before, "++") || isPunct(before, "--")) return false;
	const named = isName(before, "of") && !headBefore(tokens, at - 1);
	const ends = (wide && isPunct(before, "}")) || endsValue(tokens, at - 1);
	return !isPunct(tokens[at + 1], "]") && (named || ends);
}

// Whether what a for head binds or sets may end before tokens[at], which makes an of or in there
// the head's word: a value, a pattern or a type, but not a <T> cast before a name.
function headBefore(tokens: readonly Token[], at: number): boolean {
	const typed = isPunct(tokens[at - 1], ">") ? typeArgumentsStart(tokens, at - 1) : at;
	return isPunct(tokens[at - 1], "}") || endsValue(tokens, typed - 1);
}

// Where the member that starts at tokens[own], its name or its [, and ends at tokens[end] stands: a
// token at the level of the whole, and the tokens after it: the member's own, then the one past
// each non-null assertion, cast and pair of parentheses around it.
function placeOf(
	tokens: readonly Token[],
	own: number,
	end: number,
): { readonly at: number; readonly after: readonly number[] } {
	let at = own;
	const after = [end + 1];
	for (let k = end + 1; ; after.push(k)) {
		const next = tokens[k];
		if (asserts(tokens, k)) k++;
		else if (["as", "satisfies"].some((word) => isName(next, word))) {
			// A for head's of or in ends the type before it.
			const past = typeEnd(tokens, k + 1);
			const clause = topLevel(
				tokens,
				k + 1,
				past,
				(token, at) => forClause(token) && !memberDot(tokens, at - 1),
			);
			k = clause < 0 ? past : clause;
		} else if (isPunct(next, ")") && next?.head !== true) {
			at = matchingOpener(tokens, k);
			k++;
		} else return { at, after };
	}
}

// Whether the token at tokens[at] is a non-null assertion's ! rather than a !='s, whose marks stand
// together.
function asserts(tokens: readonly Token[], at: number): boolean {
	const next = tokens[at + 1];
	return isPunct(tokens[at], "!") && !(isPunct(next, "=") && next?.start === tokens[at]?.end);
}

// Whether a token is the of or in that may follow a for head's target.
const forClause = (token: Token | undefined): boolean =>
	isName(token, "in") || (isName(token, "of") && token?.head === true);

// Adds to `ends` each token at which the operand of the prefix ++ or -- at tokens[at] may end: that
// of a chain of names, brackets, templates, type arguments and assertions, which a < or a string
// after a value may go on with or not.
function operandEnds(tokens: readonly Token[], at: number, ends: Set<number>): void {
	let k = at + 1;
	for (; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token?.type === "punct" && OPENERS.has(token.value)) k = argumentsOf(tokens, k).close;
		else if (isPunct(token, "<")) {
			ends.add(k);
			// Type arguments a call or a template follows, or a cast.
			const close = typeArgumentsEnd(tokens, k);
			const past = tokens[close + 1];
			const typed = isPunct(past, "(") || past?.type === "string" || !endsValue(tokens, k - 1);
			if (!typed || openerBefore(tokens, close) !== openerBefore(tokens, k)) return;
			k = close;
		} else if (token?.type === "punct") {
			if (isPunct(token, ".") || isPunct(token, "#") || (asserts(tokens, k) && !token.line))
				continue;
			break;
		} else if (k > at + 1 && endsValue(tokens, k - 1)) {
			// A class's or a function's head holds more than one name.
			const head = ["class", "function", "async"].some((word) => isName(tokens[k - 1], word));
			if (head || isName(token, "extends")) continue;
			if (token?.type !== "string") break;
			ends.add(k);
		}
	}
	ends.add(k);
}

// A compound assignment's operator, which gives a member a value made from the one it had. Its
// marks stand together, as a type argument's > and the = after it may not.
const COMPOUND = /^(?:[-+*/%&|^]|\*\*|<<|>>>?)=/;

// Where the assignment or the head ends whose target is the member or the pattern that stands at
// tokens[at], with tokens[after] after it: a target of a for-in or for-of head or of an assignment
// pattern, at any depth, with a default or not; -1 for none, as a default's own value, a head's
// later parts and a template's code are none. `patterns` holds the end for each [ or { read
// before.
function targetEnd(
	tokens: readonly Token[],
	at: number,
	after: number,
	patterns: Map<number, number>,
): number {
	const open = openerBefore(tokens, at);
	const ends = [",", "]", "}"].some((mark) => isPunct(tokens[after], mark));
	const clause = forClause(tokens[after]);
	if (open < 0 || !(ends || clause || assigns(tokens, after))) return -1;
	const head = isPunct(tokens[open], "(");
	for (let k = at - 1; k > open && !isPunct(tokens[k], ","); k--) {
		const token = tokens[k];
		// A template with substitutions, back to its start.
		if (token?.type === "value" && token.value === "`") {
			for (const end = k + 1; k > open && tokens[k]?.after !== end; ) k--;
		} else if (token?.type === "punct" && CLOSERS.has(token.value)) k = matchingOpener(tokens, k);
		else if (isPunct(token, "${") || isPunct(token, ";")) return -1;
		else if (isPunct(token, "=") && !isPunct(tokens[k + 1], ">")) return -1;
		else if (forClause(token) && headBefore(tokens, k)) return -1;
	}
	if (head) {
		const lead = isName(tokens[open - 1], "await") ? open - 2 : open - 1;
		return clause && isName(tokens[lead], "for") ? argumentsOf(tokens, open).close : -1;
	}
	if (isPunct(tokens[open], "[") && memberBracket(tokens, open)) return -1;
	const known = patterns.get(open);
	if (known !== undefined) return known;
	const past = argumentsOf(tokens, open).close + 1;
	const assignment = typeAt(tokens, open) ? -1 : valueEnd(tokens, past + 1);
	const end = assigns(tokens, past) ? assignment : targetEnd(tokens, open, past, patterns);
	patterns.set(open, end);
	return end;
}

// Whether the [ or { at tokens[open], whose bracket an = follows, starts a type rather than a
// pattern: after | or &, which no pattern follows, or as the type of a const, let or var or of a
// parameter.
function typeAt(tokens: readonly Token[], open: number): boolean {
	const lead = tokens[open - 1];
	if (isPunct(lead, "|") || isPunct(lead, "&")) return true;
	if (!isPunct(lead, ":")) return false;
	const bound = tokens[open - 2];
	const group = isPunct(bound, "]") || isPunct(bound, "}");
	if (!group && bound?.type !== "name") return false;
	const start = group ? matchingOpener(tokens, open - 2) : open - 2;
	const before = tokens[start - 1];
	if (["const", "let", "var"].some((word) => isName(before, word))) return true;
	const parameter = isPunct(before, "(") || isPunct(before, ",");
	return parameter && isPunct(tokens[openerBefore(tokens, start)], "(");
}

// What a runner config, or a module it imports, sets: its keys, and each module key's values. A
// computed key, a computed method or accessor name, or a member set through brackets, that isn't
// one plain string could be any key: each is reported as unread, as is a slash scan can't settle
// (scan's slashes). A text whose unsettled places (scan's) read another way give other settings is
// one the scanner can't read, as one that ends open is.
export function runnerSettings(text: string): RunnerSettings {
	const first = readSettings(text, new Set());
	const same = (other: RunnerSettings): boolean => sameResult(first.read, other);
	return settled(text, first, readSettings, same) ? first.read : { ...first.read, open: true };
}

// The name, or the whole string (a template without a substitution among them), at tokens[at].
function wordAt(tokens: readonly Token[], found: readonly Scanned[], at: number): string | null {
	const token = tokens[at];
	if (token?.type === "name") return token.value;
	if (token?.type !== "string") return null;
	const entry = found[token.literal];
	if (entry === undefined || entry.computed === true) return null;
	return entry.value;
}

// Whether the object literal around tokens[at] goes on to a config: walking out through the object
// and array literals and parentheses around it, the outermost one is returned, an arrow's value,
// exported, spread, an argument of a call but JSON.stringify's, a member's value, or a declared
// name's value that the text hands on so.
function handedOn(tokens: readonly Token[], at: number): boolean {
	let open = openerBefore(tokens, at);
	for (;;) {
		// An arrow's value.
		if (isPunct(tokens[open - 1], ">") && isPunct(tokens[open - 2], "=")) return true;
		const outer = openerBefore(tokens, open);
		if (outer < 0 || blockAt(tokens, outer)) break;
		if (isPunct(tokens[outer], "(") && tokens[outer - 1]?.type === "name") break;
		open = outer;
	}
	const before = tokens[open - 1];
	const outer = openerBefore(tokens, open);
	if (isPunct(tokens[outer], "(") && tokens[outer - 1]?.type === "name") {
		return !stringified(tokens, outer);
	}
	const equals = isPunct(before, "=") && !isPunct(tokens[open - 2], "=") ? open - 1 : -1;
	if (equals < 0) return true;
	let start = equals - 1;
	while (start > 0 && !["const", "let", "var"].some((word) => isName(tokens[start - 1], word))) {
		if (isPunct(tokens[start], ";") || isPunct(tokens[start], "{") || start < equals - 64)
			return true;
		start--;
	}
	const name = tokens[start];
	if (name?.type !== "name" || isName(tokens[start - 2], "export")) return true;
	for (const [k, token] of tokens.entries()) {
		// Another object's member, but a spread (...name).
		const member = isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".");
		if (k === start || !isName(token, name.value) || member) continue;
		const call = openerBefore(tokens, k);
		const only = isPunct(tokens[k - 1], "(") && isPunct(tokens[k + 1], ",");
		if (!only || !stringified(tokens, call)) return true;
	}
	return false;
}

// Whether the ( at tokens[open] is JSON.stringify's.
function stringified(tokens: readonly Token[], open: number): boolean {
	return (
		isName(tokens[open - 1], "stringify") &&
		memberDot(tokens, open - 2) &&
		isName(tokens[open - 3], "JSON")
	);
}

// runnerSettings' reading with the unsettled places in `flips` read the other way, and the places
// it found.
function readSettings(
	text: string,
	flips: ReadonlySet<number>,
): { readonly read: RunnerSettings; readonly points: readonly number[] } {
	const { tokens, found, open, points, slashes } = scan(text, flips);
	const bound = constants(tokens);
	// The tokens TypeScript's types are written with, which set no key and use no value.
	const types = typePositions(tokens);
	const keys: string[] = [];
	const values: RunnerSettings["values"][number][] = [];
	const unplaced: Unplaced[] = [];
	const folders: RunnerSettings["folders"][number][] = [];
	const handed: string[] = [];
	const stack: string[] = [];
	// Where the keys stand, which the redirecting names' own rule leaves to the key rules.
	const keyed = new Set<number>();
	// The { of each object literal set as typecheck's value.
	const typechecks = new Set<number>();
	// A folder key's value: a literal string, true or false, an inline PostCSS setting, or else read
	// as one the reader can't place. Each item below is written as tokens[at, until).
	const folder = (key: string, at: number, start: number, end: number, until = end): void => {
		const only = end === step(tokens, start) ? tokens[start] : undefined;
		const entry = only?.type === "string" ? found[only.literal] : undefined;
		if (entry !== undefined && entry.computed !== true) folders.push({ key, value: entry.value });
		else if (isName(only, "true") || isName(only, "false")) {
			folders.push({ key, value: only?.value === "true" });
		} else if (key !== "postcss" || !isPunct(tokens[start], "{")) {
			unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, at, until) });
		}
	};
	const read = (key: string, at: number, start: number, end: number, until = end): void => {
		const shape = valueShape(tokens, bound, start, end);
		for (const literal of shape.literals) {
			const entry = found[tokens[literal.at]?.literal ?? -1];
			if (literal.url || entry === undefined) continue;
			const { value, computed } = entry;
			values.push({ key, value, ...(computed === true ? { computed } : {}) });
		}
		if (!shape.placed) {
			const why = schemeWhy(tokens, found, shape);
			unplaced.push({ call: key, why, tokens: rendered(text, tokens, at, until) });
		}
	};
	// A computed key, tokens[open] its [: the one plain string it holds, or null for any other value,
	// which could be any key.
	const plainKey = (open: number): string | null => {
		const { args, close } = argumentsOf(tokens, open);
		const only = args.length === 1 ? args[0] : undefined;
		const string = only !== undefined && only[1] === only[0] + 1 ? tokens[only[0]] : undefined;
		const entry = string?.type === "string" ? found[string.literal] : undefined;
		return entry === undefined || entry.computed === true || close !== step(tokens, open + 1)
			? null
			: entry.value;
	};
	const unread = (start: number, end: number): void => {
		unplaced.push({ call: "key", why: "unread", tokens: rendered(text, tokens, start, end) });
	};
	// A key's value, tokens[start, end), read by the key's rule; at is the key's own token, and an item
	// is written as tokens[at, until).
	const settle = (key: string, at: number, start: number, end: number, until = end): void => {
		if (MODULE_KEYS.has(key)) read(key, at, start, end, until);
		if (FOLDER_KEYS.has(key)) folder(key, at, start, end, until);
		// The mode Vite reads .env files for, Vitest's test.mode among them.
		if (key === "mode" && !plainMode(tokens, found, start, end)) {
			unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, at, until) });
		}
		// The prefixes of the .env values Vite puts in the test processes' environment: Vite's own.
		const prefix = key === "envPrefix" && !vitePrefix(tokens, found, start, end);
		// A key named for one of Node's own variables, which a config's env may take whole.
		if (UNREAD_KEYS.has(key) || prefix || NODE_ENV.test(key)) {
			unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, at, until) });
		}
		const off = end === start + 1 && isName(tokens[start], "false");
		if (key === "typecheck" && !off) {
			if (isPunct(tokens[start], "{") && argumentsOf(tokens, start).close + 1 === end) {
				typechecks.add(start);
			} else unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, at, until) });
		}
	};
	// One of typecheck's keys, its prototype or a spread in its object, or a member set by one of
	// their names, written as tokens[start, end).
	const typecheckKey = (key: string, start: number, end: number): void => {
		unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, start, end) });
	};
	const typecheckMember = (key: string): boolean => TYPECHECK_KEYS.has(key) || key === "__proto__";
	// A member deleted: the value the key has where no config sets it comes back, which no reader here
	// places for a module, folder or unread key, for the mode, or for an environment's key; and the
	// test settings, whose default turns the file module cache on.
	const removed = (key: string, at: number, until: number): void => {
		const placedBy =
			MODULE_KEYS.has(key) || FOLDER_KEYS.has(key) || key === "envPrefix" || key === "mode";
		if (placedBy || UNREAD_KEYS.has(key) || NODE_ENV.test(key) || key === "test") {
			unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, at, until) });
		}
	};
	// The test settings set whole as a member, past the shared factory's cache setting.
	const replaced = (at: number, until: number): void => {
		unplaced.push({ call: "test", why: "unread", tokens: rendered(text, tokens, at, until) });
	};
	// A plugin hook, as a key, a method or a member set, written as tokens[start, end).
	const hook = (key: string, start: number, end: number): void => {
		unplaced.push({ call: key, why: "unread", tokens: rendered(text, tokens, start, end) });
	};
	// A member set otherwise than by a plain =, read by the = rules below: its key at tokens[at], its
	// value tokens[start, end), empty for one the reader can't place, written as tokens[at, until).
	const set = (key: string, at: number, start: number, end: number, until: number): void => {
		keys.push(key);
		settle(key, at, start, end, until);
		if (key === "test") replaced(at, until);
		const own = isPunct(tokens[at], "[") ? at - 1 : at;
		if (PLUGIN_HOOKS.has(key)) hook(key, chainStart(tokens, own), until);
		if (typecheckMember(key)) typecheckKey(key, at, until);
	};
	const patterns = new Map<number, number>();
	const operands = new Set<number>();
	// The value a member set at tokens[operator] assigns: after =, or after ||=, &&= or ??=.
	const assigned = (operator: number): number =>
		isPunct(tokens[operator], "=") ? operator + 1 : operator + 3;
	// Where a class member that starts at tokens[at] ends: after a method's body, or a field's value.
	const memberEnd = (at: number): number => {
		if (isPunct(tokens[step(tokens, at)], "(")) return methodEnd(tokens, at);
		const equals = typed(tokens, step(tokens, at));
		return isPunct(tokens[equals], "=") ? valueEnd(tokens, equals + 1) : step(tokens, at);
	};
	// The brackets open at tokens[k], with a class body's braces marked.
	const track = (token: Token, k: number): void => {
		if (isPunct(token, "{") && classBody(tokens, k)) stack.push(CLASS_BODY);
		else if (token.type === "punct" && OPENERS.has(token.value)) stack.push(token.value);
		else if (token.type === "punct" && CLOSERS.has(token.value)) stack.pop();
	};
	// Each token, a template's substitutions' code among them; a redirecting name there is left to its
	// own rule below.
	let substituted = 0;
	for (let k = 0; k < tokens.length; k++) {
		const token = tokens[k];
		if (token === undefined) break;
		const next = step(tokens, k);
		const after = tokens[next];
		const inside = k < substituted;
		substituted = Math.max(substituted, next);
		if (types[k] === 1) {
			track(token, k);
			continue;
		}
		if (inside && REDIRECTING_NAMES.has(wordAt(tokens, found, k) ?? "")) continue;
		if (token.type === "name" && memberDot(tokens, k - 1) && assigns(tokens, next)) {
			keys.push(token.value);
			keyed.add(k);
			const value = assigned(next);
			settle(token.value, k, value, valueEnd(tokens, value));
			if (token.value === "test") replaced(k, valueEnd(tokens, value));
			if (PLUGIN_HOOKS.has(token.value))
				hook(token.value, chainStart(tokens, k), valueEnd(tokens, value));
			if (typecheckMember(token.value)) typecheckKey(token.value, k, valueEnd(tokens, value));
		}
		// A member deleted, which brings back the value the key has where no config sets it.
		if (token.type === "name" && memberDot(tokens, k - 1) && deleted(tokens, k)) {
			keys.push(token.value);
			keyed.add(k);
			removed(token.value, k, next);
		}
		// A member set or deleted through brackets: config.resolve["alias"] = ….
		if (isPunct(token, "[") && memberBracket(tokens, k)) {
			const close = argumentsOf(tokens, k).close;
			if (assigns(tokens, close + 1) || deleted(tokens, close)) {
				const key = plainKey(k);
				if (key === null) unread(k, close + 1);
				else if (!assigns(tokens, close + 1)) {
					keys.push(key);
					removed(key, k, close + 1);
				} else {
					keys.push(key);
					const value = assigned(close + 1);
					settle(key, k, value, valueEnd(tokens, value));
					if (key === "test") replaced(k, valueEnd(tokens, value));
					if (PLUGIN_HOOKS.has(key)) hook(key, chainStart(tokens, k - 1), valueEnd(tokens, value));
					if (typecheckMember(key)) typecheckKey(key, k, valueEnd(tokens, value));
				}
				keyed.add(k + 1);
			}
		}
		// A member set past a non-null assertion, casts or parentheses, by a compound or an update
		// operator, or as a target of an assignment pattern or of a for-in or for-of head: only an
		// assignment gives it a value the reader may place, and a target with a default takes one of
		// two.
		const update = isPunct(token, "++") || isPunct(token, "--");
		if (update && !endsValue(tokens, k, true)) operandEnds(tokens, k, operands);
		const dotted =
			token.type === "name" && isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".");
		// Outside a generator, an async function or a module, yield and await may be variables.
		const word =
			isPunct(token, "[") && ["yield", "await"].some((each) => isName(tokens[k - 1], each));
		if (dotted || word || (isPunct(token, "[") && memberBracket(tokens, k))) {
			const end = dotted ? k : argumentsOf(tokens, k).close;
			const place = placeOf(tokens, k, end);
			const after = place.after.at(-1) ?? tokens.length;
			const equals = assigns(tokens, after);
			const targetedTo = targetEnd(tokens, place.at, after, patterns);
			const target = targetedTo >= 0;
			const changed =
				place.after.some((each) => operands.has(each)) ||
				(["++", "--"].some((mark) => isPunct(tokens[after], mark)) && endsValue(tokens, after)) ||
				COMPOUND.test(text.slice(tokens[after]?.start ?? text.length));
			if (target || (equals ? word || after > end + 1 : changed)) {
				const value = equals ? assigned(after) : tokens.length;
				const until = target ? targetedTo : valueEnd(tokens, equals ? value : after);
				const key = dotted ? token.value : plainKey(k);
				keyed.add(dotted ? k : k + 1);
				if (key === null || (equals && target)) unread(k, until);
				else set(key, k, value, equals ? until : value, until);
			}
		}
		// A class body's member: a method, an accessor or a field, by a name or a string, after a
		// modifier or not; a computed one could be any key.
		if (stack.at(-1) === CLASS_BODY && (token.type === "name" || token.type === "string")) {
			const lead = tokens[k - 1];
			const starts =
				isPunct(lead, "{") ||
				isPunct(lead, "}") ||
				isPunct(lead, ";") ||
				isPunct(lead, "*") ||
				token.line ||
				MEMBER_MODIFIERS.has(lead?.value ?? "");
			const modifier =
				MEMBER_MODIFIERS.has(token.value) &&
				token.type === "name" &&
				(after?.type === "name" || after?.type === "string" || isPunct(after, "["));
			const member = [";", "=", "(", ":", "?", "!", "}"].some((mark) => isPunct(after, mark));
			if (starts && !modifier && (member || after?.line === true)) {
				const key = token.type === "name" ? token.value : wordAt(tokens, found, k);
				if (key === null) unread(k, next);
				else {
					keys.push(key);
					keyed.add(k);
					if (PLUGIN_HOOKS.has(key)) hook(key, k, memberEnd(k));
					// A field's value, and an accessor, as an object literal's; a field without one, written
					// with its type.
					const equals = typed(tokens, next);
					const typedEnd = isPunct(after, ":") ? typeEnd(tokens, next + 1) : next;
					if (isPunct(tokens[equals], "=") && !isPunct(after, "(")) {
						settle(key, k, equals + 1, valueEnd(tokens, equals + 1));
					} else if (!isPunct(after, "(") || isName(lead, "get") || isName(lead, "set")) {
						settle(key, k, k, next, typedEnd);
					}
				}
			}
		}
		if (stack.at(-1) === CLASS_BODY && isPunct(token, "[")) {
			const lead = tokens[k - 1];
			const starts = isPunct(lead, "{") || isPunct(lead, "}") || isPunct(lead, ";") || token.line;
			if (starts || MEMBER_MODIFIERS.has(lead?.value ?? ""))
				unread(k, argumentsOf(tokens, k).close + 1);
		}
		// A generator method's * stands before its name, and an async one's async before that.
		const star = isPunct(tokens[k - 1], "*") ? (isName(tokens[k - 2], "async") ? 2 : 1) : 0;
		const first = tokens[k - 1 - star];
		const opens = isPunct(first, "{") || isPunct(first, ",");
		if (stack.at(-1) === "{" && opens) {
			let key: string | null = null;
			let colon = -1;
			// An index signature's or a mapped type's brackets ([k: string], [K in Keys]) name no key.
			const typed =
				tokens[k + 1]?.type === "name" &&
				(isPunct(tokens[k + 2], ":") || isName(tokens[k + 2], "in"));
			const computed = isPunct(token, "[") && !typed ? argumentsOf(tokens, k).close : -1;
			const accessor =
				token.type === "name" &&
				["get", "set", "async"].includes(token.value) &&
				isPunct(after, "[");
			if ((token.type === "name" || token.type === "string") && isPunct(after, ":")) {
				key = token.value;
				colon = next;
			} else if (computed >= 0 && isPunct(tokens[computed + 1], ":")) {
				key = plainKey(k);
				colon = computed + 1;
				if (key === null) unread(k, computed + 1);
			} else if (
				(computed >= 0 && isPunct(tokens[computed + 1], "(")) ||
				(accessor && isPunct(tokens[argumentsOf(tokens, next).close + 1], "("))
			) {
				// A computed method or accessor name.
				unread(k, accessor ? argumentsOf(tokens, next).close + 1 : computed + 1);
			} else if (token.type === "name" && [",", "}", "("].some((mark) => isPunct(after, mark))) {
				key = token.value;
			} else if (token.type === "string" && isPunct(after, "(")) {
				// A method named by a string: "transform"(code) { … }.
				key = wordAt(tokens, found, k);
				if (key === null) unread(k, next);
			} else if (
				token.type === "name" &&
				["get", "set", "async"].includes(token.value) &&
				(after?.type === "name" || after?.type === "string") &&
				isPunct(tokens[next + 1], "(")
			) {
				key = wordAt(tokens, found, next);
				if (key === null) unread(k, next + 1);
			}
			if (key !== null) {
				keys.push(key);
				keyed.add(k);
				keyed.add(k + 1);
				if (key === "root" && handedOn(tokens, k)) handed.push(key);
				// A shorthand's item shows the object it stands in, which tells one from another of its
				// name in the same file.
				const method = isPunct(after, "(") || after?.type === "name";
				const object = openerBefore(tokens, k);
				const shorthand = colon < 0 && !method;
				const from = shorthand ? object : k;
				const until = shorthand ? argumentsOf(tokens, object).close + 1 : k + 1;
				if (colon >= 0) settle(key, k, colon + 1, valueEnd(tokens, colon + 1));
				else if (!isPunct(after, "(")) settle(key, from, k, k + 1, until);
				else if (key === "typecheck") typecheckKey(key, k, methodEnd(tokens, k));
				if (PLUGIN_HOOKS.has(key)) {
					const end =
						colon >= 0 ? valueEnd(tokens, colon + 1) : method ? methodEnd(tokens, k) : until;
					hook(key, from, end);
				}
				if (typechecks.has(object) && typecheckMember(key)) {
					const end =
						colon >= 0 ? valueEnd(tokens, colon + 1) : method ? methodEnd(tokens, k) : until;
					typecheckKey(key, from, end);
				}
			}
			if (isPunct(token, ".") && typechecks.has(openerBefore(tokens, k))) {
				typecheckKey("typecheck", k, valueEnd(tokens, k + 3));
			}
		}
		track(token, k);
	}
	for (const [k, token] of tokens.entries()) {
		if (types[k] === 1) continue;
		const word = wordAt(tokens, found, k);
		const member = memberDot(tokens, k - 1);
		const named = word !== null && REDIRECTING_NAMES.has(word) && !keyed.has(k);
		const setter = token.type === "name" && UNSEEN_SETTERS.has(token.value);
		const json =
			isName(token, "JSON") &&
			!member &&
			(!isPunct(tokens[k + 1], ".") || isName(tokens[k + 2], "parse"));
		// A setter's name as a string, and Object read otherwise than through a named member, or its
		// create, which sets keys by descriptors.
		const spelled = token.type === "string" && word !== null && UNSEEN_SETTERS.has(word);
		const called = isPunct(tokens[k + 1], ".") ? tokens[k + 2] : undefined;
		const object = isName(token, "Object") && (called?.type !== "name" || isName(called, "create"));
		// An env read below another object than process or import.meta, by name or by a string key,
		// but where it is set, which the key rule reads: a write below it, a setter given it or a name
		// bound to it reach the env Vitest starts the test processes with.
		const bracket = isPunct(tokens[k - 1], "[") && isPunct(tokens[k + 1], "]");
		const owner = member || (bracket && memberBracket(tokens, k - 1)) ? k - 1 : -1;
		const read =
			word === "env" &&
			owner > 0 &&
			!keyed.has(k) &&
			!OWN_ENVIRONMENTS.has(rendered(text, tokens, chainStart(tokens, owner - 1), owner));
		// A pattern's env with a default value ({ env = {} } = config.test) binds it under its name.
		const defaulted =
			isName(token, "env") &&
			(isPunct(tokens[k - 1], "{") || isPunct(tokens[k - 1], ",")) &&
			isPunct(tokens[k + 1], "=") &&
			!isPunct(tokens[k + 2], "=") &&
			!isPunct(tokens[k + 2], ">") &&
			isPunct(tokens[openerBefore(tokens, k)], "{");
		// A use of an envPrefix or envDir value but the key that sets it: a call on it, an alias, a
		// spread, Object.values and the like, which may change what Vite reads.
		const used = (word === "envPrefix" || word === "envDir") && !keyed.has(k);
		// A with statement, whose body sets the object's keys by bare names: with (config) mode = ….
		const scoped = isName(token, "with") && !member && isPunct(tokens[k + 1], "(");
		// A binding exported as mode, which the module's namespace object holds as a key that a spread
		// or a merge hands on to a config: export const mode = …, export { tier as mode }.
		const exports =
			exportedName(tokens, k) ||
			(word === "mode" && exportedLater(tokens, k)) ||
			exportClause(tokens, k) ||
			exportedFrom(tokens, k) ||
			exportedPattern(tokens, k);
		const exported = word === "mode" && !member && !keyed.has(k) && exports;
		if (
			named ||
			setter ||
			json ||
			spelled ||
			object ||
			read ||
			defaulted ||
			scoped ||
			exported ||
			used
		) {
			unplaced.push({ call: word ?? "", why: "unread", tokens: useText(text, tokens, k) });
		}
		if (word === "Proxy") {
			unplaced.push({ call: word, why: "proxy", tokens: useText(text, tokens, k) });
		}
	}
	unplaced.push(...slashes.map((at) => slashUse(text, at)));
	return { read: { keys, values, unplaced, folders, handed, open }, points };
}

// The words a type starts with or holds before another type, after which it isn't whole yet.
const TYPE_PREFIXES = new Set([
	...["keyof", "typeof", "readonly", "unique", "infer", "new", "extends"],
]);

// Which tokens TypeScript's types are written with, where no running code can stand: an interface's
// name, type parameters and body; a type alias's; and the annotation of a name or a pattern a
// declaration binds, or of a parameter. Each type is read only as far as it surely goes (typeExtent).
// A cast's type, type arguments and a return type stay read, as code may stand there: as may be a
// function's name, < a comparison and a : after ) a conditional's.
function typePositions(tokens: readonly Token[]): Uint8Array {
	const marked = new Uint8Array(tokens.length);
	const mark = (start: number, end: number): void => {
		marked.fill(1, start, Math.min(end, tokens.length));
	};
	for (let k = 0; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		if (marked[k] === 1 || isPunct(tokens[k - 1], ".")) continue;
		// A name of its own, not the in, instanceof or of after a variable a script names interface.
		const name = tokens[k + 1];
		const declares = name?.type === "name" && !name.line && endsValue(tokens, k + 1);
		if (isName(token, "interface") && declares) {
			const body = interfaceBody(tokens, k + 1);
			if (body >= 0) mark(k, argumentsOf(tokens, body).close + 1);
		} else if (isName(token, "type") && declares) {
			const equals = isPunct(tokens[k + 2], "<") ? anglesEnd(tokens, k + 2) + 1 : k + 2;
			const plain = !isPunct(tokens[equals + 1], "=") && !isPunct(tokens[equals + 1], ">");
			if (equals > k + 1 && isPunct(tokens[equals], "=") && plain) {
				mark(k, typeExtent(tokens, equals + 1));
			}
		} else if (isPunct(token, ":") && annotated(tokens, k)) mark(k, typeExtent(tokens, k + 1));
	}
	return marked;
}

// Whether the type read up to tokens[at] is whole: it ends in a name but a prefix TYPE_PREFIXES
// holds, which after a member's dot or # is a name too, a string or a number, a closing bracket or
// the > of type arguments. asserts is a prefix before a name on its line and is after a name (asserts
// x is T); each names a type elsewhere.
function typeWhole(tokens: readonly Token[], at: number): boolean {
	const token = tokens[at];
	if (token === undefined) return false;
	const next = tokens[at + 1];
	if (isName(token, "asserts")) return next?.type !== "name" || next.line;
	if (isName(token, "is")) return tokens[at - 1]?.type !== "name" || !typeWhole(tokens, at - 1);
	const owned = memberDot(tokens, at - 1) || isPunct(tokens[at - 1], "#");
	if (token.type === "name") return owned || !TYPE_PREFIXES.has(token.value);
	if (token.type !== "punct") return true;
	if (token.value === ">") return !isPunct(tokens[at - 1], "=");
	return [")", "]", "}"].includes(token.value);
}

// Where a type that starts at tokens[from] surely ends: at a mark no type holds at its own level (a
// closer, a ;, and outside type arguments a , = ! ? or :), at a name, string or number after a whole
// type but extends or is, and at a line that starts after a whole type unless | or & goes on, as
// TypeScript ends a type there.
function typeExtent(tokens: readonly Token[], from: number): number {
	let depth = 0;
	let angles = 0;
	let last = -1;
	for (let k = from; k < tokens.length; last = k, k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined) break;
		const whole = last >= 0 && typeWhole(tokens, last);
		const top = depth === 0 && angles === 0;
		const goesOn = isPunct(token, "|") || isPunct(token, "&");
		if (depth === 0 && whole && token.line && !goesOn) return k;
		if (token.type !== "punct") {
			if (top && whole && !isName(token, "extends") && !isName(token, "is")) return k;
			continue;
		}
		if (token.value === "=" && isPunct(tokens[k + 1], ">")) k++;
		else if (OPENERS.has(token.value)) depth++;
		else if (CLOSERS.has(token.value)) {
			if (depth === 0) return k;
			depth--;
		} else if (token.value === "<") angles++;
		else if (token.value === ">") {
			if (angles > 0) angles--;
			else if (depth === 0) return k;
		} else if (depth === 0 && token.value === ";") return k;
		else if (top && [",", "=", "!", "?", ":"].includes(token.value)) return k;
	}
	return tokens.length;
}

// The > that closes the type parameters or arguments the < at tokens[open] opens, past brackets and
// arrows in them; -1 where a ; or a closer comes first.
function anglesEnd(tokens: readonly Token[], open: number): number {
	let angles = 0;
	for (let k = open; k < tokens.length; k = step(tokens, k)) {
		const token = tokens[k];
		if (token === undefined || isPunct(token, ";")) return -1;
		if (token.type !== "punct") continue;
		if (token.value === "<") angles++;
		else if (token.value === ">" && !isPunct(tokens[k - 1], "=")) {
			if (--angles === 0) return k;
		} else if (OPENERS.has(token.value)) k = argumentsOf(tokens, k).close;
		else if (CLOSERS.has(token.value)) return -1;
	}
	return -1;
}

// The { that opens the body of an interface whose name is tokens[at], past its type parameters and
// its extends clause; -1 where anything else follows.
function interfaceBody(tokens: readonly Token[], at: number): number {
	let k = at + 1;
	if (isPunct(tokens[k], "<")) {
		const close = anglesEnd(tokens, k);
		if (close < 0) return -1;
		k = close + 1;
	}
	if (isName(tokens[k], "extends")) {
		for (k++; k < tokens.length; k++) {
			const token = tokens[k];
			if (token?.type === "name" || isPunct(token, ".") || isPunct(token, ",")) continue;
			if (!isPunct(token, "<")) break;
			const close = anglesEnd(tokens, k);
			if (close < 0) return -1;
			k = close;
		}
	}
	return isPunct(tokens[k], "{") ? k : -1;
}

// Whether the : at tokens[colon] starts a type annotation: of a name or a pattern a declaration binds
// (let a: T, let a!: T, const { a }: T), or of a parameter, written after ( or , directly in
// parentheses (a: T, a?: T, ...a: T, private a: T, { a }: T).
function annotated(tokens: readonly Token[], colon: number): boolean {
	let at = colon - 1;
	if (isPunct(tokens[at], "?") || isPunct(tokens[at], "!")) at--;
	const target = tokens[at];
	const pattern = isPunct(target, "}") || isPunct(target, "]");
	if (!pattern && target?.type !== "name") return false;
	let first = pattern ? matchingOpener(tokens, at) : at;
	const rest = [1, 2, 3].every((back) => isPunct(tokens[first - back], "."));
	if (rest) first -= 3;
	else if (isPunct(tokens[first - 1], ".")) return false;
	const keyword = tokens[first - 1];
	// A member's name (tools.const[0]) and the const of as const declare nothing.
	const owner = tokens[first - 2];
	const cast = isName(owner, "as") && !memberDot(tokens, first - 3);
	const owned = isPunct(owner, ".") || isPunct(owner, "#") || cast;
	if (isName(keyword, "const") || isName(keyword, "var")) return !owned;
	// A script may name a variable let: let[a] is its member, and a name on the next line is a label.
	if (isName(keyword, "let")) return !isPunct(tokens[first], "[") && tokens[first]?.line === false;
	while (tokens[first - 1]?.type === "name" && MODIFIERS.has(tokens[first - 1]?.value ?? "")) {
		first--;
	}
	const lead = tokens[first - 1];
	const listed = isPunct(lead, "(") || isPunct(lead, ",");
	return listed && isPunct(tokens[openerBefore(tokens, first)], "(");
}

// The marker the settings reader keeps for a class body's braces, whose members are keys too.
const CLASS_BODY = "class{";
// The words that may stand before a class member's name.
const MEMBER_MODIFIERS = new Set([
	...["static", "get", "set", "async", "readonly", "public", "private", "protected", "override"],
	...["declare", "accessor", "abstract"],
]);

// The marks no class body's own head reaches back over; an open ( or [ holds an object in the clause.
const BODY_STOPS = [";", "{", "}", "(", "["];

// Whether the { at tokens[open] opens a class body: class, a name, type arguments and an extends or
// implements clause before it.
function classBody(tokens: readonly Token[], open: number): boolean {
	if (isName(tokens[open - 1], "extends")) return false;
	for (let k = open - 1; k >= 0 && k > open - 64; k--) {
		const token = tokens[k];
		if (token === undefined || BODY_STOPS.some((mark) => isPunct(token, mark))) return false;
		if (isPunct(token, ")") || isPunct(token, "]")) {
			k = matchingOpener(tokens, k);
			continue;
		}
		if (isName(token, "class") && !memberDot(tokens, k - 1) && classStart(tokens, k)) return true;
	}
	return false;
}

// Whether the extends at tokens[at] is a class's own, after class, a name and type parameters, and no
// type's.
function classHead(tokens: readonly Token[], at: number): boolean {
	const name = isPunct(tokens[at - 1], ">") ? typeArgumentsStart(tokens, at - 1) - 1 : at - 1;
	return isName(tokens[name], "class") || isName(tokens[name - 1], "class");
}

// Whether the class at tokens[at] starts a class rather than naming a member: a clause or the body
// follows it, past the class's own name and type parameters.
function classStart(tokens: readonly Token[], at: number): boolean {
	if (isPunct(tokens[at - 1], "#") || memberStart(tokens, at)) return false;
	const clause = (k: number): boolean =>
		["extends", "implements"].some((word) => isName(tokens[k], word));
	let next = at + 1;
	if (tokens[next]?.type === "name" && !clause(next)) next++;
	if (isPunct(tokens[next], "<")) next = typeArgumentsEnd(tokens, next) + 1;
	return isPunct(tokens[next], "{") || clause(next);
}

// Where a method that starts at tokens[at] (its name, or get, set or async before it) ends: after its
// body's }, or after its parameters where no body follows.
function methodEnd(tokens: readonly Token[], at: number): number {
	let open = at + 1;
	while (open < tokens.length && !isPunct(tokens[open], "(")) open++;
	const close = argumentsOf(tokens, open).close;
	const typed = bodyAfter(tokens, close);
	const body = typed >= 0 ? typed : close + 1;
	return isPunct(tokens[body], "{") ? argumentsOf(tokens, body).close + 1 : close + 1;
}

// --- a runner config's default export and the shared factory it takes ---

// A value a module imports by name: the local name, the name its module exports it as ("default"
// for a default import, "*" for the whole module), and the specifier, with the kind of the call that
// loads the module where no clause does.
export interface ImportedName {
	readonly local: string;
	readonly imported: string;
	readonly specifier: string;
	readonly kind?: LiteralKind;
}

// The from of the import or export declaration whose keyword is tokens[at]: the one whose next token
// is a string, past the names, commas and * before it, a brace group stepped over whole; -1 where the
// declaration names no module so.
function clauseFrom(tokens: readonly Token[], at: number): number {
	const named = (k: number): boolean => isName(tokens[k], FROM) && tokens[k + 1]?.type === "string";
	const first = tokens[isName(tokens[at + 1], "type") ? at + 2 : at + 1];
	if (isName(tokens[at], "export") && !isPunct(first, "{") && !isPunct(first, "*")) return -1;
	for (let k = at + 1; k < tokens.length; k++) {
		const token = tokens[k];
		if (named(k)) return k;
		if (isPunct(token, "{")) {
			const { close } = argumentsOf(tokens, k);
			return named(close + 1) ? close + 1 : -1;
		}
		const alias = token?.type === "string" && isName(tokens[k - 1], "as");
		if (token?.type !== "name" && !isPunct(token, "*") && !isPunct(token, ",") && !alias) return -1;
	}
	return -1;
}

// An import or export declaration that names a module by a literal: its keyword and its from, the
// literal, and whether it is type-only.
interface Clause {
	readonly at: number;
	readonly from: number;
	readonly specifier: string;
	readonly type: boolean;
}

function clausesOf(tokens: readonly Token[], found: readonly Scanned[]): Clause[] {
	return tokens.flatMap((token, at) => {
		const keyword = isName(token, IMPORT) || isName(token, "export");
		const from = keyword && startsDeclaration(tokens, at) ? clauseFrom(tokens, at) : -1;
		const entry = from < 0 ? undefined : found[tokens[from + 1]?.literal ?? -1];
		if (entry === undefined || entry.computed === true) return [];
		return [{ at, from, specifier: entry.value, type: typeOnly(tokens, at, from + 1) }];
	});
}

// The names the clause's braces at tokens[open] list, each with its token and the name it is listed
// as; none for any other token, and a type-only name is left out.
function listedNames(
	tokens: readonly Token[],
	found: readonly Scanned[],
	open: number,
): { readonly at: number; readonly name: string; readonly as: string }[] {
	if (!isPunct(tokens[open], "{")) return [];
	return argumentsOf(tokens, open).args.flatMap(([from, to]) => {
		const name = wordAt(tokens, found, from);
		const renamed = isName(tokens[from + 1], "as");
		const as = renamed ? wordAt(tokens, found, from + 2) : name;
		if (name === null || as === null || to !== (renamed ? from + 3 : from + 1)) return [];
		return [{ at: from, name, as }];
	});
}

// The names a module's import clauses bind: the default one, a whole module's (imported "*") and
// the listed ones, renamed or not; a type import or a type-only name brings in no value.
function clauseNames(tokens: readonly Token[], found: readonly Scanned[]): ImportedName[] {
	const names: ImportedName[] = [];
	for (const { at, from, specifier, type } of clausesOf(tokens, found)) {
		if (type || !isName(tokens[at], IMPORT)) continue;
		for (let k = at + 1; k < from; k++) {
			const local = tokens[isPunct(tokens[k], "*") ? k + 2 : k];
			if (isPunct(tokens[k], "{")) {
				for (const { name, as } of listedNames(tokens, found, k)) {
					names.push({ local: as, imported: name, specifier });
				}
				break;
			}
			if (local?.type !== "name") continue;
			if (isPunct(tokens[k], "*")) names.push({ local: local.value, imported: "*", specifier });
			else if (k === at + 1 && (k + 1 === from || isPunct(tokens[k + 1], ","))) {
				names.push({ local: local.value, imported: "default", specifier });
			}
		}
	}
	return names;
}

// The values a module imports by name: the name of a default import, and the names of a clause.
export function importedNames(text: string, options: ModuleOptions = {}): ImportedName[] {
	const { tokens, found } = jsxScan(text, new Set(), options);
	return clauseNames(tokens, found).filter(({ imported }) => imported !== "*");
}

// The names a module hands on from another, each as it exports it and as the other module does, "*"
// for every name (export * from) or for the whole module (export * as name from): by an export …
// from, or by an export clause or a default export of a name an import clause binds, or a plain const
// binds to a module it loads in place; and the namespaces it imports whole (import * as name from),
// each by its local name. A type-only clause or name hands on nothing.
export function forwardedNames(
	text: string,
	options: ModuleOptions = {},
): {
	readonly reexports: readonly ImportedName[];
	readonly namespaces: readonly ImportedName[];
} {
	const { tokens, found } = jsxScan(text, new Set(), options);
	const imports = clauseNames(tokens, found);
	const reexports: ImportedName[] = [];
	for (const { at, from, specifier, type } of clausesOf(tokens, found)) {
		if (type || !isName(tokens[at], "export")) continue;
		const as = at + 4 === from ? wordAt(tokens, found, at + 3) : null;
		if (isPunct(tokens[at + 1], "*")) {
			reexports.push({ local: as ?? "*", imported: "*", specifier });
			continue;
		}
		for (const { name, as } of listedNames(tokens, found, at + 1)) {
			reexports.push({ local: as, imported: name, specifier });
		}
	}
	const own = ownExports(tokens, found);
	if (own.length > 0) {
		const loaded = loadedModules(tokens, found, aliases(tokens, found, options.esm === true));
		const bound = [...imports, ...loaded.flatMap(loadedNames)];
		for (const { name, as } of own) {
			for (const entry of bound) if (entry.local === name) reexports.push({ ...entry, local: as });
		}
	}
	return { reexports, namespaces: imports.filter(({ imported }) => imported === "*") };
}

// A name a declaration gives what a call loads: the local name and its token, null for a pattern's
// element the reader doesn't follow, the member it takes ("*" for the whole module), null for one it
// can't tell, and the block that holds the declaration (from -1 for the file).
interface LoadedName {
	readonly local: string | null;
	readonly imported: string | null;
	readonly at: number;
	readonly block: Block;
}

// A call that loads a module by a literal where no clause does: its kind, its reference past an
// await and the wrappers around it, its literals, and the names a plain const declaration binds it
// to, by its place where an awaited Promise.all lists it; null where it is used any other way.
interface Loaded {
	readonly kind: LiteralKind;
	readonly ref: Reference;
	readonly literals: readonly { readonly kind: LiteralKind; readonly value: string }[];
	readonly names: readonly LoadedName[] | null;
}

// The import(), require, made require and vi.importActual calls that name a module by a literal, but
// a type's import and the one vi.mock takes in place of a path, which load nothing by themselves.
function loadedModules(
	tokens: readonly Token[],
	found: readonly Scanned[],
	names: Aliases,
): Loaded[] {
	return tokens.flatMap((token, open): Loaded[] => {
		const call = isPunct(token, "(") ? callAt(tokens, open, names) : null;
		if (call === null || !call.loads) return [];
		const actual = isName(tokens[calleeEnd(tokens, open)], "importActual");
		const promised = call.kind === "dynamic" || (call.kind === "mock" && actual);
		if (!promised && call.kind !== "require" && call.kind !== "create-require") return [];
		const { args, close } = argumentsOf(tokens, open);
		if (call.kind === "dynamic" && unloaded(tokens, call.start, close, names)) return [];
		const [first] = args;
		const literals = (first === undefined ? COMPUTED : shapeOf(tokens, first[0], first[1]))
			.literals;
		const plain = unwrapped(tokens, call.start, close, names);
		const awaited = promised && isName(tokens[plain.start - 1], "await");
		const ref = awaited ? unwrapped(tokens, plain.start - 1, plain.end, names) : plain;
		return [
			{
				kind: call.kind,
				ref,
				literals: literals.flatMap(({ at, url }) => {
					const value = wordAt(tokens, found, at);
					return value === null ? [] : [{ kind: url ? "url" : call.kind, value }];
				}),
				names:
					awaited === promised ? constNames(tokens, found, ref) : gatheredNames(tokens, found, ref),
			},
		];
	});
}

// What has a promise's members, an object's own among them.
const SETTLED: object = Promise.resolve();

// Whether the import() of tokens[start, close] loads nothing where it stands: typeof import(…) and
// import(…).T, which only a type reads anything from, and the first argument of a vi.mock call.
function unloaded(tokens: readonly Token[], start: number, close: number, names: Aliases): boolean {
	const member = isPunct(tokens[close + 1], ".") ? tokens[close + 2]?.value : undefined;
	if (member !== undefined && !(member in SETTLED)) return true;
	if (isName(tokens[start - 1], "typeof")) {
		let next = close + 1;
		while (isPunct(tokens[next], "[")) next = argumentsOf(tokens, next).close + 1;
		return !["(", ".", "!", "<"].some((mark) => isPunct(tokens[next], mark));
	}
	const mock = isPunct(tokens[start - 1], "(") ? callAt(tokens, start - 1, names) : null;
	const actual = isName(tokens[calleeEnd(tokens, start - 1)], "importActual");
	const whole = isPunct(tokens[close + 1], ",") || isPunct(tokens[close + 1], ")");
	return mock?.kind === "mock" && !actual && whole;
}

// The names a const declaration of a block or the file that isn't exported binds the value of
// tokens[start, end], or its element `index`, to: one name for all of it, or a pattern's; null for
// any other place.
function constNames(
	tokens: readonly Token[],
	found: readonly Scanned[],
	{ start, end }: Pick<Reference, "start" | "end">,
	index = -1,
): LoadedName[] | null {
	const target = isPunct(tokens[start - 1], "=") ? declaredTarget(tokens, start - 1) : null;
	if (target?.keyword !== "const" || target.exported || valueEnd(tokens, start) !== end + 1) {
		return null;
	}
	let open = target.pattern ? matchingOpener(tokens, target.at) : target.at;
	let close = target.at;
	if (index >= 0) {
		const { args } = argumentsOf(tokens, open);
		const rest = args.slice(0, index + 1).some(([from]) => isPunct(tokens[from], "."));
		if (!isPunct(tokens[open], "[") || rest) return null;
		const [from, to] = args[index] ?? [open, open];
		if (from === to) return [];
		[open, close] = [from, to - 1];
	}
	const around = openerBefore(tokens, start);
	if (around >= 0 && !isPunct(tokens[around], "{")) return null;
	const block = {
		start: around,
		end: around < 0 ? tokens.length : argumentsOf(tokens, around).close,
	};
	if (open === close && tokens[open]?.type === "name") {
		return [{ local: tokens[open]?.value ?? "", imported: "*", at: open, block }];
	}
	if (!isPunct(tokens[open], "{") || argumentsOf(tokens, open).close !== close) return null;
	return argumentsOf(tokens, open).args.map(([from, to]) => {
		const name = isPunct(tokens[from + 1], ":") ? from + 2 : from;
		const plain = tokens[name]?.type === "name" && to === name + 1;
		const local = plain ? (tokens[name]?.value ?? "") : null;
		return { local, imported: wordAt(tokens, found, from), at: name, block };
	});
}

// The names a const array pattern gives the promise at tokens[start, end] by its place in the list
// of an awaited Promise.all; null for any other place.
function gatheredNames(
	tokens: readonly Token[],
	found: readonly Scanned[],
	{ start, end }: Reference,
): LoadedName[] | null {
	const list = openerBefore(tokens, start);
	const call = list - 1;
	const callee = ["await", "Promise", ".", "all"];
	if (!isPunct(tokens[list], "[") || !isPunct(tokens[call], "(")) return null;
	if (callee.some((word, k) => tokens[call - 4 + k]?.value !== word)) return null;
	const { args } = argumentsOf(tokens, list);
	const index = args.findIndex(([from, to]) => from === start && to === end + 1);
	if (index < 0 || args.slice(0, index).some(([from]) => isPunct(tokens[from], "."))) return null;
	const only = argumentsOf(tokens, call);
	if (only.args.length !== 1) return null;
	return constNames(tokens, found, { start: call - 4, end: only.close }, index);
}

// The names a load's declaration gives its module's exports in the whole file, as an import clause
// gives them.
function loadedNames({ literals, names }: Loaded): ImportedName[] {
	return literals.flatMap(({ kind, value: specifier }) =>
		(names ?? []).flatMap(({ local, imported, block }) => {
			const read = local !== null && imported !== null && block.start < 0;
			return read ? [{ local, imported, specifier, kind }] : [];
		}),
	);
}

// The tokens a load the reader doesn't follow is written with: what is read from it and called where
// it stands, or else its entry of an object literal, or the statement around it.
function loadText(text: string, tokens: readonly Token[], { ref }: Loaded): string {
	let end = ref.end;
	for (;;) {
		const call = callAfter(tokens, end);
		if (call >= 0) end = argumentsOf(tokens, call).close;
		else if (isPunct(tokens[end + 1], "[")) end = argumentsOf(tokens, end + 1).close;
		else if (isPunct(tokens[end + 1], ".") && tokens[end + 2]?.type === "name") end += 2;
		else break;
	}
	if (end > ref.end) return rendered(text, tokens, ref.start, end + 1);
	let at = ref.start;
	let open = openerBefore(tokens, at);
	for (; open >= 0 && !isPunct(tokens[open], "{"); open = openerBefore(tokens, open)) at = open;
	const entry =
		open < 0 || blockAt(tokens, open)
			? undefined
			: argumentsOf(tokens, open).args.find(([from, to]) => from <= at && at < to);
	return entry === undefined
		? useText(text, tokens, at)
		: rendered(text, tokens, entry[0], entry[1]);
}

// The names of its own a module exports, each with its token and the name it is exported as: those a
// clause that names no module lists, and the one export default hands on, past the parentheses, casts
// and non-null assertions around it.
function ownExports(
	tokens: readonly Token[],
	found: readonly Scanned[],
): ReturnType<typeof listedNames> {
	return tokens.flatMap((token, at) => {
		const exported = isName(token, "export") && startsDeclaration(tokens, at);
		if (!exported || openerBefore(tokens, at) >= 0 || clauseFrom(tokens, at) >= 0) return [];
		if (!isName(tokens[at + 1], "default")) return listedNames(tokens, found, at + 1);
		const [from, to] = valueWithin(tokens, at + 2, valueEnd(tokens, at + 2) - 1);
		if (from !== to || tokens[from]?.type !== "name") return [];
		return [{ at: from, name: tokens[from]?.value ?? "", as: "default" }];
	});
}

// Each import or export declaration that names a module by a literal: its specifier, and whether it
// is an import of named exports alone (import { a, b as c } from), the one form a runner's callers
// may take it by. A type-only import loads nothing and is left out.
export function importClauses(
	text: string,
	options: ModuleOptions = {},
): { readonly specifier: string; readonly named: boolean }[] {
	const { tokens, found } = jsxScan(text, new Set(), options);
	return clausesOf(tokens, found).flatMap(({ at, from, specifier, type }) => {
		const imports = isName(tokens[at], IMPORT);
		if (imports && type) return [];
		const braces = isPunct(tokens[at + 1], "{") && argumentsOf(tokens, at + 1).close === from - 1;
		return [{ specifier, named: imports && braces }];
	});
}

// Whether the { at tokens[open] starts a function's body: an arrow's, or one after a parameter list
// and any return type, not a statement head's or a catch's.
function functionBody(tokens: readonly Token[], open: number): boolean {
	if (!isPunct(tokens[open], "{")) return false;
	if (isPunct(tokens[open - 1], ">") && isPunct(tokens[open - 2], "=")) return true;
	for (let k = open - 1; k >= 0 && k > open - 64; k--) {
		if (!isPunct(tokens[k], ")") || (k !== open - 1 && bodyAfter(tokens, k) !== open)) continue;
		const list = matchingOpener(tokens, k);
		// A method may be named catch; a clause follows its try's }, and a call a dot or a #.
		const led = ["}", ".", "#"].some((mark) => isPunct(tokens[list - 2], mark));
		const method = !led || classBody(tokens, openerBefore(tokens, list));
		return !statementHead(tokens, list) && (method || !isName(tokens[list - 1], "catch"));
	}
	return false;
}

// The values a function whose parameters' ( is tokens[open] returns, each tokens[start, end): an
// arrow's expression, or each return's value at the function's own level; null where the reader
// finds no body.
function returned(tokens: readonly Token[], open: number): (readonly [number, number])[] | null {
	const close = argumentsOf(tokens, open).close;
	const typed = bodyAfter(tokens, close);
	const after = typed >= 0 ? typed : close + 1;
	const arrow = isPunct(tokens[after], "=") && isPunct(tokens[after + 1], ">");
	const body = arrow ? after + 2 : after;
	if (!isPunct(tokens[body], "{")) return arrow ? [[body, valueEnd(tokens, body)]] : null;
	const end = argumentsOf(tokens, body).close;
	const values: (readonly [number, number])[] = [];
	for (let k = body + 1; k < end; k++) {
		if (!isName(tokens[k], "return") || memberDot(tokens, k - 1)) continue;
		let own = true;
		for (let o = openerBefore(tokens, k); o > body; o = openerBefore(tokens, o)) {
			if (functionBody(tokens, o)) own = false;
		}
		if (own) values.push([k + 1, valueEnd(tokens, k + 1)]);
	}
	return values;
}

// What a module exports as `name` ("default" for its default export): a function's parameters' (
// (a function, an arrow, or a const bound to either), or else the value as tokens[start, end), and
// the declaration's name where the export is a local binding; null where the reader finds no such
// export in a form it reads, or the local binding is no function or const the module binds once at
// its own level.
type Exported = ({ readonly params: number } | { readonly value: readonly [number, number] }) & {
	readonly local?: number;
};
function exportOf(tokens: readonly Token[], name: string): Exported | null {
	// A value, or the function it is.
	const exportedValue = (start: number, end: number): Exported | null => {
		let k = isName(tokens[start], "async") ? start + 1 : start;
		if (isName(tokens[k], "function")) {
			k++;
			if (tokens[k]?.type === "name") k++;
			return isPunct(tokens[k], "(") ? { params: k } : null;
		}
		if (isPunct(tokens[k], "(") && functionAt(tokens, k, end)) return { params: k };
		return { value: [start, end] };
	};
	// The function or const declaration of a local name the module binds there alone.
	const declared = (local: string): Exported | null => {
		const [site, ...more] = bindingSites(tokens, local);
		if (site === undefined || more.length > 0) return null;
		if (openerBefore(tokens, site) >= 0) return null;
		if (isName(tokens[site - 1], "function") && isPunct(tokens[site + 1], "(")) {
			return { params: site + 1, local: site };
		}
		if (!isName(tokens[site - 1], "const")) return null;
		const equals = typed(tokens, site + 1);
		if (!isPunct(tokens[equals], "=")) return null;
		const value = exportedValue(equals + 1, valueEnd(tokens, equals + 1));
		return value === null ? null : { ...value, local: site };
	};
	for (const [k, token] of tokens.entries()) {
		if (!isName(token, "export") || !startsDeclaration(tokens, k)) continue;
		const next = tokens[k + 1];
		if (name === "default" && isName(next, "default")) {
			let at = k + 2;
			if (isName(tokens[at], "async")) at++;
			if (!isName(tokens[at], "function")) return exportedValue(k + 2, valueEnd(tokens, k + 2));
			at++;
			if (tokens[at]?.type !== "name") return isPunct(tokens[at], "(") ? { params: at } : null;
			return declared(tokens[at]?.value ?? "");
		}
		if (isName(next, "function") && isName(tokens[k + 2], name) && isPunct(tokens[k + 3], "(")) {
			return declared(name);
		}
		if (isName(next, "const") && isName(tokens[k + 2], name)) return declared(name);
		if (!isPunct(next, "{") || isName(tokens[argumentsOf(tokens, k + 1).close + 1], FROM)) continue;
		for (const [from, to] of argumentsOf(tokens, k + 1).args) {
			const renamed = isName(tokens[from + 1], "as");
			const as = renamed ? tokens[from + 2]?.value : tokens[from]?.value;
			if (as === name && to === (renamed ? from + 3 : from + 1)) {
				return declared(tokens[from]?.value ?? "");
			}
		}
	}
	return null;
}

// A member of an object literal, tokens[s, e), by a plain key: a name or a string before a colon,
// or a shorthand; its key, or null for a spread, a computed key, a method or any other form.
function plainKey(
	tokens: readonly Token[],
	found: readonly Scanned[],
	s: number,
	e: number,
): string | null {
	const token = tokens[s];
	if (token === undefined || token.type === "punct") return null;
	if (isPunct(tokens[s + 1], ":") || (e === s + 1 && token.type === "name")) {
		return wordAt(tokens, found, s);
	}
	return null;
}

// tokens[from, to) past the parentheses, casts and non-null assertions written around it.
function bare(tokens: readonly Token[], from: number, to: number): [number, number] {
	for (;;) {
		const grouped = isPunct(tokens[from], "(") && argumentsOf(tokens, from).close === to - 1;
		const castAt = topLevel(
			tokens,
			from,
			to,
			(token, at) => at > from && (isName(token, "as") || isName(token, "satisfies")),
		);
		if (grouped) [from, to] = [from + 1, to - 1];
		else if (castAt > from) to = castAt;
		else if (isPunct(tokens[to - 1], "!") && to - 1 > from) to--;
		else return [from, to];
	}
}

// Whether a member of the test settings past the factory's, tokens[s, e), sets only plain keys but
// fsModuleCache: a plain key, a shorthand, or a spread of an object literal of such members, or of a
// conditional of them.
function plainMember(
	tokens: readonly Token[],
	found: readonly Scanned[],
	s: number,
	e: number,
	depth: number,
): boolean {
	if (depth > 8) return false;
	if (!(isPunct(tokens[s], ".") && isPunct(tokens[s + 2], "."))) {
		const key = plainKey(tokens, found, s, e);
		return key !== null && key !== "fsModuleCache";
	}
	const literal = (start: number, end: number): boolean => {
		const [from, to] = bare(tokens, start, end);
		const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
		if (question >= from) {
			const colon = colonOf(tokens, question, to);
			return colon >= 0 && literal(question + 1, colon) && literal(colon + 1, to);
		}
		if (!isPunct(tokens[from], "{") || argumentsOf(tokens, from).close !== to - 1) return false;
		return argumentsOf(tokens, from).args.every(([a, b]) =>
			plainMember(tokens, found, a, b, depth + 1),
		);
	};
	return literal(s + 3, e);
}

// Whether tokens[start, end) keeps a factory's config whole: a call of a factory (a name `factory`
// holds); a const the file binds once to such a value; mergeConfig (a name `merger` holds) whose
// first argument is one and whose later configs are laterConfig's; an object literal whose first
// member spreads one, with no other spread, whose test settings, if it sets them, are an object
// literal whose first member spreads that const's test settings, with only plainMember's members
// after it; and a conditional of them. A factory or mergeConfig counts only by a name the file
// binds once. Each read of a const goes into `reads`.
function factoryValue(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
	factory: (local: string) => boolean,
	merger: (local: string) => boolean,
	reads: Set<number>,
	depth = 0,
): boolean {
	if (depth > 8) return false;
	const [from, to] = bare(tokens, start, end);
	const again = (s: number, e: number): boolean =>
		factoryValue(tokens, found, s, e, factory, merger, reads, depth + 1);
	const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
	if (question >= from) {
		const colon = colonOf(tokens, question, to);
		return colon >= 0 && again(question + 1, colon) && again(colon + 1, to);
	}
	const head = tokens[from];
	if (head?.type === "name" && isPunct(tokens[from + 1], "(")) {
		const { args, close } = argumentsOf(tokens, from + 1);
		if (close !== to - 1 || bindingSites(tokens, head.value).length !== 1) return false;
		if (factory(head.value)) return true;
		const [first, ...later] = args;
		return (
			merger(head.value) &&
			first !== undefined &&
			again(first[0], first[1]) &&
			later.every(([s, e]) => laterConfig(tokens, found, s, e))
		);
	}
	if (head?.type === "name" && to === from + 1) {
		const sites = bindingSites(tokens, head.value);
		const [site] = sites;
		if (sites.length !== 1 || site === undefined || !isName(tokens[site - 1], "const"))
			return false;
		reads.add(from);
		const equals = typed(tokens, site + 1);
		return isPunct(tokens[equals], "=") && again(equals + 1, valueEnd(tokens, equals + 1));
	}
	if (!isPunct(head, "{") || argumentsOf(tokens, from).close !== to - 1) return false;
	const [first, ...rest] = argumentsOf(tokens, from).args;
	const spread = (member: readonly [number, number] | undefined): boolean =>
		member !== undefined && isPunct(tokens[member[0]], ".") && isPunct(tokens[member[0] + 2], ".");
	if (first === undefined || !spread(first) || !again(first[0] + 3, first[1])) return false;
	const base = first[1] === first[0] + 4 ? tokens[first[0] + 3] : undefined;
	return rest.every(([s, e]) => {
		const key = plainKey(tokens, found, s, e);
		if (key === null || key === "fsModuleCache") return false;
		if (key !== "test") return true;
		const value = s + 2;
		if (base?.type !== "name" || !isPunct(tokens[s + 1], ":")) return false;
		if (!isPunct(tokens[value], "{") || argumentsOf(tokens, value).close !== e - 1) return false;
		const [own, ...more] = argumentsOf(tokens, value).args;
		const keeps =
			own !== undefined &&
			own[1] === own[0] + 6 &&
			spread(own) &&
			isName(tokens[own[0] + 3], base.value) &&
			isPunct(tokens[own[0] + 4], ".") &&
			isName(tokens[own[0] + 5], "test");
		return keeps && more.every(([a, b]) => plainMember(tokens, found, a, b, 0));
	});
}

// Whether a config mergeConfig merges over the factory's, tokens[start, end), is an object literal
// of plain keys whose test settings, if it sets them, are an object literal of plainMember's
// members: the merge puts any other test value in place of the factory's settings.
function laterConfig(
	tokens: readonly Token[],
	found: readonly Scanned[],
	start: number,
	end: number,
): boolean {
	const [from, to] = bare(tokens, start, end);
	const literal = (s: number, e: number): boolean =>
		isPunct(tokens[s], "{") && argumentsOf(tokens, s).close === e - 1;
	if (!literal(from, to)) return false;
	return argumentsOf(tokens, from).args.every(([s, e]) => {
		const key = plainKey(tokens, found, s, e);
		if (key === null) return false;
		if (key !== "test") return true;
		const [open, close] = bare(tokens, s + 2, e);
		if (!isPunct(tokens[s + 1], ":") || !literal(open, close)) return false;
		return argumentsOf(tokens, open).args.every(([a, b]) => plainMember(tokens, found, a, b, 0));
	});
}

// Whether what a module exports as `name` ("default" for its default export) keeps a factory's
// config whole (factoryValue): the value, or each value the function returns, with each const it
// reads read only there.
export function keepsFactory(
	text: string,
	name: string,
	factory: (local: string) => boolean,
	merger: (local: string) => boolean,
): boolean {
	const { tokens, found } = scan(text, new Set());
	const target = exportOf(tokens, name);
	if (target === null) return false;
	const values = "value" in target ? [target.value] : returned(tokens, target.params);
	if (values === null || values.length === 0) return false;
	const reads = new Set<number>();
	if (!values.every(([s, e]) => factoryValue(tokens, found, s, e, factory, merger, reads))) {
		return false;
	}
	// The object literals the config is: each value, through conditionals, mergeConfig's first
	// argument and the consts it reads, as factoryValue reads them.
	const roots = new Set<number>();
	const rootsOf = (start: number, end: number): void => {
		const [from, to] = bare(tokens, start, end);
		const question = topLevel(tokens, from, to, (token, at) => conditional(tokens, token, at));
		const colon = question >= from ? colonOf(tokens, question, to) : -1;
		const head = tokens[from];
		if (colon >= 0) {
			rootsOf(question + 1, colon);
			rootsOf(colon + 1, to);
		} else if (head?.type === "name" && isPunct(tokens[from + 1], "(")) {
			const [first] = argumentsOf(tokens, from + 1).args;
			if (first !== undefined && merger(head.value)) rootsOf(first[0], first[1]);
		} else if (head?.type === "name" && to === from + 1) {
			const [site] = bindingSites(tokens, head.value);
			const equals = site === undefined ? -1 : typed(tokens, site + 1);
			if (isPunct(tokens[equals], "=")) rootsOf(equals + 1, valueEnd(tokens, equals + 1));
		} else roots.add(from);
	};
	for (const [s, e] of values) rootsOf(s, e);
	// A const the config is read from, and the export's own declaration, stand nowhere else but
	// there, in a spread's copy of one of their members (copied) that stands in the config itself
	// (standsIn), and in an export clause of the declaration: nothing writes or deletes them, or
	// hands them, their test settings or a copy that shares their members on.
	const local = target.local === undefined ? "" : (tokens[target.local]?.value ?? "");
	const names = new Set([...reads].map((at) => tokens[at]?.value ?? ""));
	if (local !== "") names.add(local);
	return tokens.every(
		(token, k) =>
			token.type !== "name" ||
			!names.has(token.value) ||
			reads.has(k) ||
			(token.value === local && exportClause(tokens, k)) ||
			(isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 2], ".")) ||
			bindingSites(tokens, token.value).includes(k) ||
			(copied(tokens, k) && standsIn(tokens, k, roots)),
	);
}

// Whether the name at tokens[at], in a spread's copy (copied), stands in one of the object literals
// `roots` holds: the object or array literal the copy is a member or an element of is one of them,
// or is a whole member's value or a whole element of one, and so on out. A copy shares the members
// it copies, so one the module could reach any other way could change the config.
function standsIn(tokens: readonly Token[], at: number, roots: ReadonlySet<number>): boolean {
	const own = openerBefore(tokens, at);
	const grouped = isPunct(tokens[own], "(") && isPunct(tokens[own - 1], ".");
	for (let open = grouped ? openerBefore(tokens, own) : own; !roots.has(open); ) {
		if (![":", ",", "["].some((mark) => isPunct(tokens[open - 1], mark))) return false;
		const after = tokens[argumentsOf(tokens, open).close + 1];
		if (![",", "}", "]"].some((mark) => isPunct(after, mark))) return false;
		open = openerBefore(tokens, open);
	}
	return true;
}

// Whether the name at tokens[at] stands in a spread's copy of one of its members, by one key or more:
// ...name.key, or ...(name.key ?? an empty array or object literal), as an element or a member.
function copied(tokens: readonly Token[], at: number): boolean {
	const spread = (k: number): boolean =>
		isPunct(tokens[k], ".") && isPunct(tokens[k - 1], ".") && isPunct(tokens[k - 2], ".");
	let end = at + 1;
	while (isPunct(tokens[end], ".") && tokens[end + 1]?.type === "name") end += 2;
	if (end === at + 1) return false;
	let after = end;
	if (!spread(at - 1)) {
		const empty = end + 2;
		if (!isPunct(tokens[at - 1], "(") || !spread(at - 2)) return false;
		if (!isPunct(tokens[end], "?") || !isPunct(tokens[end + 1], "?")) return false;
		if (!isPunct(tokens[empty], "[") && !isPunct(tokens[empty], "{")) return false;
		const close = argumentsOf(tokens, at - 1).close;
		if (close !== empty + 2) return false;
		after = close + 1;
	}
	return [",", "}", "]"].some((mark) => isPunct(tokens[after], mark));
}

// Whether a factory module's export `name` turns Vitest's file module cache off in every config it
// returns: each an object literal with one test key and no spread after it, whose value is an
// object literal holding fsModuleCache: false once, with only plain keys after it.
export function cacheOff(text: string, name: string): boolean {
	const { tokens, found } = scan(text, new Set());
	const target = exportOf(tokens, name);
	if (target === null || "value" in target) return false;
	const values = returned(tokens, target.params);
	if (values === null || values.length === 0) return false;
	return values.every(([start, end]) => {
		const [from, to] = bare(tokens, start, end);
		if (!isPunct(tokens[from], "{") || argumentsOf(tokens, from).close !== to - 1) return false;
		const members = argumentsOf(tokens, from).args;
		const at = members.findIndex(([s, e]) => plainKey(tokens, found, s, e) === "test");
		const test = members[at];
		if (test === undefined || !isPunct(tokens[test[0] + 1], ":")) return false;
		if (members.slice(at + 1).some(([s, e]) => plainKey(tokens, found, s, e) === null))
			return false;
		if (members.filter(([s, e]) => plainKey(tokens, found, s, e) === "test").length !== 1)
			return false;
		const open = test[0] + 2;
		if (!isPunct(tokens[open], "{") || argumentsOf(tokens, open).close !== test[1] - 1)
			return false;
		const settings = argumentsOf(tokens, open).args;
		const keys = settings.map(([s, e]) => plainKey(tokens, found, s, e));
		const off = settings.findIndex(
			([s, e], k) => keys[k] === "fsModuleCache" && e === s + 3 && isName(tokens[s + 2], "false"),
		);
		const after = keys.slice(off + 1);
		return (
			off >= 0 &&
			keys.filter((key) => key === "fsModuleCache").length === 1 &&
			after.every((key) => key !== null)
		);
	});
}

// --- markup ---

// What a stylesheet names as CSS reads it: each @import rule's string or url() and each url()
// anywhere, cooked; whether it holds a form no reader here follows (a string argument of a
// function that fetches it as an image or a source, CSS modules' composes … from and @value …
// from, a url() or a string CSS reads as bad); and whether its text ends inside a comment, a
// string or a url().
export interface Markup {
	readonly urls: readonly string[];
	readonly unsupported: boolean;
	readonly open: boolean;
}

interface StyleToken {
	readonly type: "name" | "function" | "at" | "string" | "url" | "punct";
	readonly value: string;
}

// The functions that fetch a string argument as an image or a source.
const STRING_FETCHES = new Set(["image-set", "-webkit-image-set", "image", "src", "cross-fade"]);
// The functions a fetching function may hold: url(), whose string is a reference read as one, and
// type(), whose string is a MIME type.
const FETCH_ARGUMENTS = new Set(["url", "type"]);
const CSS_BLANK = /[ \t\n\r\f]/;

// A stylesheet's tokens as CSS Syntax reads them, comments left out and escapes cooked, with names,
// function names and at-rule names in lower case.
function styleTokens(text: string): {
	readonly tokens: StyleToken[];
	readonly bad: boolean;
	readonly open: boolean;
} {
	const tokens: StyleToken[] = [];
	let bad = false;
	let i = 0;
	// An escape at text[at], a backslash: what it stands for and where it ends; null before a line
	// break, which it doesn't escape.
	const escapeAt = (at: number): { readonly text: string; readonly end: number } | null => {
		const next = text[at + 1] ?? "";
		if (next === "") return { text: "�", end: at + 1 };
		if (/[\n\r\f]/.test(next)) return null;
		const hex = /^[0-9A-Fa-f]{1,6}/.exec(text.slice(at + 1, at + 7))?.[0];
		if (hex === undefined) return { text: next, end: at + 2 };
		let end = at + 1 + hex.length;
		if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
		else if (CSS_BLANK.test(text[end] ?? "")) end++;
		const point = Number.parseInt(hex, 16);
		const plain = point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff);
		return { text: plain ? String.fromCodePoint(point) : "�", end };
	};
	const nameChar = (c: string): boolean => /[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) > 0x7f;
	const name = (): string => {
		let read = "";
		while (i < text.length) {
			const c = text[i] ?? "";
			const cooked = c === "\\" ? escapeAt(i) : null;
			if (cooked !== null) {
				read += cooked.text;
				i = cooked.end;
			} else if (c !== "\\" && nameChar(c)) {
				read += c;
				i++;
			} else break;
		}
		return read;
	};
	// A string from its quote at text[i]: its cooked value, "bad" for one a line break ends, or
	// null for one the text ends inside.
	const string = (): string | "bad" | null => {
		const quote = text[i];
		let value = "";
		for (i++; i < text.length; ) {
			const c = text[i] ?? "";
			if (c === quote) {
				i++;
				return value;
			}
			if (/[\n\r\f]/.test(c)) return "bad";
			if (c === "\\") {
				const next = text[i + 1] ?? "";
				if (next === "\r" && text[i + 2] === "\n") i += 3;
				else if (/[\n\r\f]/.test(next)) i += 2;
				else {
					const cooked = escapeAt(i) ?? { text: "", end: i + 1 };
					value += cooked.text;
					i = cooked.end;
				}
			} else {
				value += c;
				i++;
			}
		}
		return null;
	};
	// An unquoted url( value from text[i] to its ): its cooked value, "bad" for one CSS reads as a bad
	// url, or null for one the text ends inside.
	const url = (): string | "bad" | null => {
		let value = "";
		while (i < text.length) {
			const c = text[i] ?? "";
			if (c === ")") {
				i++;
				return value;
			}
			if (CSS_BLANK.test(c)) {
				while (CSS_BLANK.test(text[i] ?? "")) i++;
				if (text[i] === ")") {
					i++;
					return value;
				}
				return i < text.length ? "bad" : null;
			}
			const code = c.charCodeAt(0);
			if (c === '"' || c === "'" || c === "(" || code < 0x20 || code === 0x7f) return "bad";
			if (c === "\\") {
				const cooked = escapeAt(i);
				if (cooked === null) return "bad";
				value += cooked.text;
				i = cooked.end;
			} else {
				value += c;
				i++;
			}
		}
		return null;
	};
	while (i < text.length) {
		const c = text[i] ?? "";
		const next = text[i + 1] ?? "";
		if (CSS_BLANK.test(c)) i++;
		else if (c === "/" && next === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) return { tokens, bad, open: true };
			i = end + 2;
		} else if (c === '"' || c === "'") {
			const value = string();
			if (value === null) return { tokens, bad, open: true };
			if (value === "bad") bad = true;
			else tokens.push({ type: "string", value });
		} else if (c === "@") {
			i++;
			tokens.push({ type: "at", value: name().toLowerCase() });
		} else if (nameChar(c) || (c === "\\" && escapeAt(i) !== null)) {
			const read = name().toLowerCase();
			if (text[i] !== "(") tokens.push({ type: "name", value: read });
			else {
				i++;
				let k = i;
				while (CSS_BLANK.test(text[k] ?? "")) k++;
				if (read !== "url" || text[k] === '"' || text[k] === "'") {
					tokens.push({ type: "function", value: read });
				} else {
					i = k;
					const value = url();
					if (value === null) return { tokens, bad, open: true };
					if (value === "bad") bad = true;
					else tokens.push({ type: "url", value });
				}
			}
		} else {
			tokens.push({ type: "punct", value: c });
			i++;
		}
	}
	return { tokens, bad, open: false };
}

// A stylesheet's references and the forms it holds that no reader here follows.
export function stylesheet(text: string): Markup {
	const { tokens, bad, open } = styleTokens(text);
	const urls: string[] = [];
	let unsupported = bad;
	// The functions and parentheses open, innermost last.
	const functions: string[] = [];
	let rule = "";
	let property = "";
	let imported = false;
	for (const [k, token] of tokens.entries()) {
		const inner = functions.at(-1);
		if (token.type === "function") {
			// Below a function that fetches a string, any function but url() and type() can bring one in:
			// a custom property's var(), an if() branch, a custom function.
			const fetching = functions.some((name) => STRING_FETCHES.has(name));
			if (fetching && !FETCH_ARGUMENTS.has(token.value)) unsupported = true;
			functions.push(token.value);
		} else if (token.type === "at") {
			rule = token.value;
			imported = rule === IMPORT;
		} else if (token.type === "url") {
			urls.push(token.value);
			imported = false;
		} else if (token.type === "string") {
			if (inner === "url" || (imported && inner === undefined)) urls.push(token.value);
			else if (inner !== "type" && functions.some((name) => STRING_FETCHES.has(name))) {
				unsupported = true;
			}
			imported = false;
		} else if (token.type === "name") {
			if (token.value === FROM && (property === "composes" || rule === "value")) unsupported = true;
			if (tokens[k + 1]?.value === ":" && inner === undefined && property === "") {
				property = token.value;
			}
		} else if (token.value === "(") functions.push("(");
		else if (token.value === ")") functions.pop();
		else if (token.value === ";" || token.value === "{" || token.value === "}") {
			rule = "";
			property = "";
			imported = false;
		}
	}
	return { urls, unsupported, open };
}

// An element's attribute as a page holds it: its element's and its own name in lower case, its
// value with character references decoded, whether the value holds a reference this reader
// doesn't decode, and the URLs it names: its value for an attribute that names one file a browser
// or Vite fetches, each candidate's for a srcset, and null for any other attribute.
export interface PageAttribute {
	readonly element: string;
	readonly name: string;
	readonly value: string;
	readonly unknown: boolean;
	readonly urls: readonly string[] | null;
}

export interface PageScript {
	// The kind its first type attribute gives it: a script the module reader reads, an import map,
	// or another kind of data block.
	readonly kind: "module" | "importmap" | "other";
	readonly src: boolean;
	readonly text: string;
}

// What a page holds as HTML reads it: each start tag's name and attributes, each script element and
// each style element's text; whether a script holds <!--, after which HTML reads it in states this
// reader doesn't follow; whether a select holds an element other than option, optgroup, hr, script
// and template, which HTML's tree builder reads otherwise there (it ignores a title's, a style's or
// another text element's start tag, so their content is markup); and whether its text ends inside a
// comment or a tag.
export interface Page {
	readonly elements: readonly string[];
	readonly attributes: readonly PageAttribute[];
	readonly scripts: readonly PageScript[];
	readonly styles: readonly string[];
	readonly escaped: boolean;
	readonly selected: boolean;
	readonly open: boolean;
}

// The elements a select holds as HTML's tree builder reads them anywhere else.
const SELECT_HOLDS = new Set(["option", "optgroup", "hr", "script", "template"]);

// The attributes that name one URL a browser or Vite fetches, and the ones that name a set of them.
const PAGE_URL_ATTRIBUTES = new Set([
	...["src", "href", "xlink:href", "poster", "data", "background", "action", "formaction"],
]);
const PAGE_URL_SETS = new Set(["srcset", "imagesrcset"]);
// The type values HTML runs a script for: none, module, or a JavaScript MIME type.
const SCRIPT_TYPES = new Set([
	...["", "module", "text/javascript", "application/javascript", "application/ecmascript"],
	...["application/x-ecmascript", "application/x-javascript", "text/ecmascript", "text/jscript"],
	...["text/javascript1.0", "text/javascript1.1", "text/javascript1.2", "text/javascript1.3"],
	...["text/javascript1.4", "text/javascript1.5", "text/livescript", "text/x-ecmascript"],
	"text/x-javascript",
]);
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};
const HTML_BLANK = /[\t\n\f\r ]/;

// An attribute value with its numeric references and &amp; &lt; &gt; &quot; &apos; decoded, and
// whether it holds any other reference, or a numeric one HTML maps to another character.
function decoded(value: string): { readonly text: string; readonly unknown: boolean } {
	let unknown = false;
	const reference = /&(#[xX][0-9A-Fa-f]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*)(;?)/g;
	const text = value.replace(reference, (whole: string, body: string, end: string) => {
		if (body.startsWith("#")) {
			const hex = body[1] === "x" || body[1] === "X";
			const point = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
			const plain =
				point > 0 &&
				point <= 0x10ffff &&
				(point < 0xd800 || point > 0xdfff) &&
				(point < 0x80 || point > 0x9f);
			if (plain) return String.fromCodePoint(point);
		} else if (end === ";" && Object.hasOwn(NAMED_REFERENCES, body)) {
			return NAMED_REFERENCES[body] ?? whole;
		}
		unknown = true;
		return whole;
	});
	return { text, unknown };
}

// A URL attribute's value as a browser reads the URL in it: HTML drops ASCII blanks at either end,
// and the URL parser C0 controls and spaces; a blank of another kind stays.
function urlValue(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && value.charCodeAt(start) <= 0x20) start++;
	while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
	return value.slice(start, end);
}

// Each candidate URL of a srcset, as HTML splits one: a run of non-blanks after blanks and commas,
// trailing commas dropped, then its descriptors up to a comma outside parentheses.
function srcsetUrls(value: string): string[] {
	const urls: string[] = [];
	let i = 0;
	for (;;) {
		while (i < value.length && /[\t\n\f\r ,]/.test(value[i] ?? "")) i++;
		if (i >= value.length) return urls;
		let url = "";
		while (i < value.length && !HTML_BLANK.test(value[i] ?? "")) url += value[i++];
		if (url.endsWith(",")) url = url.replace(/,+$/, "");
		else {
			let depth = 0;
			for (; i < value.length; i++) {
				const c = value[i];
				if (c === "(") depth++;
				else if (c === ")") depth = Math.max(0, depth - 1);
				else if (c === "," && depth === 0) {
					i++;
					break;
				}
			}
		}
		urls.push(url);
	}
}

// The elements whose content HTML reads as text up to their own end tag: raw text (script, style,
// xmp, iframe, noembed, noframes, and noscript where scripts run, as in a browser) and RCDATA
// (title, textarea).
const TEXT_ELEMENTS = new Set([
	...["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "title", "textarea"],
]);

// A page as HTML's tokenizer reads it. Comments, doctypes and end tags are skipped, an end tag's
// attributes read with their quotes as a start tag's are; TEXT_ELEMENTS hold text up to their end
// tag, and plaintext to the page's end.
export function page(text: string): Page {
	const attributes: PageAttribute[] = [];
	const scripts: PageScript[] = [];
	const styles: string[] = [];
	const elements: string[] = [];
	let escaped = false;
	// Whether a select is open, and whether one held any other element.
	let select = false;
	let selected = false;
	const read = (open: boolean): Page => ({
		elements,
		attributes,
		scripts,
		styles,
		escaped,
		selected,
		open,
	});
	let i = 0;
	while (i < text.length) {
		const lt = text.indexOf("<", i);
		if (lt < 0) break;
		i = lt;
		const next = text[i + 1] ?? "";
		if (text.startsWith("<!--", i)) {
			// <!--> and <!---> end at once; otherwise the first --> or --!> does.
			if (text.startsWith(">", i + 4) || text.startsWith("->", i + 4)) {
				i = text.indexOf(">", i + 4) + 1;
				continue;
			}
			const ends = [text.indexOf("-->", i + 4), text.indexOf("--!>", i + 4)].filter(
				(at) => at >= 0,
			);
			if (ends.length === 0) return read(true);
			i = text.indexOf(">", Math.min(...ends)) + 1;
			continue;
		}
		const closing = next === "/" && /[A-Za-z]/.test(text[i + 2] ?? "");
		if (!closing && (next === "!" || next === "?" || next === "/")) {
			// A doctype, a bogus comment or a </ without a name: up to the next >.
			const end = text.indexOf(">", i + 2);
			if (end < 0) return read(true);
			i = end + 1;
			continue;
		}
		if (!closing && !/[A-Za-z]/.test(next)) {
			i++;
			continue;
		}
		let name = "";
		for (i += closing ? 2 : 1; i < text.length && !/[\t\n\f\r />]/.test(text[i] ?? ""); i++) {
			name += text[i];
		}
		name = name.toLowerCase();
		if (closing && name === "select") select = false;
		else if (!closing) {
			elements.push(name);
			if (select && !SELECT_HOLDS.has(name)) selected = true;
			if (name === "select") select = true;
		}
		const own: PageAttribute[] = [];
		for (;;) {
			while (i < text.length && /[\t\n\f\r /]/.test(text[i] ?? "")) i++;
			if (i >= text.length) return read(true);
			if (text[i] === ">") {
				i++;
				break;
			}
			// HTML takes an = as a name's first character.
			let attribute = text[i++] ?? "";
			while (i < text.length && !/[\t\n\f\r />=]/.test(text[i] ?? "")) attribute += text[i++];
			let k = i;
			while (HTML_BLANK.test(text[k] ?? "")) k++;
			let value = "";
			if (text[k] === "=") {
				for (k++; HTML_BLANK.test(text[k] ?? ""); ) k++;
				const quote = text[k];
				if (quote === '"' || quote === "'") {
					const end = text.indexOf(quote, k + 1);
					if (end < 0) return read(true);
					value = text.slice(k + 1, end);
					i = end + 1;
				} else {
					let end = k;
					while (end < text.length && !/[\t\n\f\r >]/.test(text[end] ?? "")) end++;
					value = text.slice(k, end);
					i = end;
				}
			}
			const lower = attribute.toLowerCase();
			const cooked = decoded(value);
			const urls = PAGE_URL_ATTRIBUTES.has(lower)
				? [urlValue(cooked.text)]
				: PAGE_URL_SETS.has(lower)
					? srcsetUrls(cooked.text)
					: null;
			own.push({ element: name, name: lower, value: cooked.text, unknown: cooked.unknown, urls });
		}
		if (closing) continue;
		attributes.push(...own);
		if (name === "plaintext") break;
		if (!TEXT_ELEMENTS.has(name)) continue;
		const close = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
		close.lastIndex = i;
		const end = close.exec(text)?.index ?? text.length;
		const body = text.slice(i, end);
		i = end;
		if (name === "style") {
			styles.push(body);
			continue;
		}
		if (name !== "script") continue;
		if (body.includes("<!--")) escaped = true;
		const type = own
			.find((attribute) => attribute.name === "type")
			?.value.trim()
			.toLowerCase();
		const kind = SCRIPT_TYPES.has(type ?? "")
			? "module"
			: type === "importmap"
				? "importmap"
				: "other";
		scripts.push({ kind, src: own.some((attribute) => attribute.name === "src"), text: body });
	}
	return read(false);
}

// A value that starts like a path from its module's folder: ., .., ./ or ../.
const RELATIVE = /^\.\.?(?:\/|$)/;
// A scheme (a drive among them) or a leading slash.
const ROOTED = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/)/;

// The path a module's literal of kind `kind` names from the module's folder, with a backslash read
// as a separator: a relative value of any kind (a test mock's path among them), a triple-slash path
// in any spelling, and a url value with no scheme and no leading slash; null for a value that names
// no file from there (a package name, an absolute path, a thread started from a path string). Read
// as written instead, a backslash value is one name in the module's own folder.
export function specifierAnchor(kind: string, value: string): string | null {
	const text = value.replaceAll("\\", "/");
	if (kind === "worker") return null;
	if (RELATIVE.test(text) || kind === "reference-path") return text;
	if (kind === "url" && !ROOTED.test(text)) return text;
	return null;
}

// Every literal that reads as a path relative to its file, whatever code uses it.
export function relativeLiterals(text: string): Literal[] {
	return literals(text).filter(({ value }) => value.startsWith("./") || value.startsWith("../"));
}
