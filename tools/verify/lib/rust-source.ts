// A reading of Rust source, made once per file for the tree rules and the reference check: the
// string literals, the names in cfg positions, the module declarations with their #[path] values
// and the include! literals. Doc text that may hold a doc test is refused, never read as code.
// Comments that aren't doc comments, nested block comments included, never count; a char literal
// never opens a string; r#name reads as name. It never fails: text rustc would refuse is read as far
// as it goes.
// The TOML of Cargo's and rustup's files is read here too, for the tree rules and the reference
// checks alike.

// unknown: a character that starts no Rust token, which rustc reports and reads past.
type TokenKind =
	| "ident"
	| "string"
	| "char"
	| "number"
	| "lifetime"
	| "punct"
	| "open"
	| "close"
	| "unknown";

interface Token {
	readonly kind: TokenKind;
	// An identifier's name (without r#), a literal's decoded value, or the character itself.
	readonly text: string;
	// Written r#name: never a keyword.
	readonly raw: boolean;
	// A C string, c"..." or cr"...", which rustc reads as one only from edition 2021 on.
	readonly cString?: boolean;
	// Text rustc 1.95.0's lexer reads otherwise than this reader: what it reads past this token
	// isn't what this reader reads.
	readonly misread?: boolean;
}

const token = (kind: TokenKind, text: string, raw = false): Token => ({ kind, text, raw });
const misreadIf = (item: Token, misread: boolean): Token => (misread ? { ...item, misread } : item);

const IDENT_START = /^[\p{XID_Start}_]$/u;
const IDENT_CONTINUE = /^\p{XID_Continue}$/u;
// The characters rustc reads as blanks (rustc_lexer's is_whitespace): tab to carriage return,
// space, next line, the two direction marks, and the line and paragraph separators. JavaScript's
// \s is another set.
const BLANKS: ReadonlySet<number> = new Set([
	0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0x200e, 0x200f, 0x2028, 0x2029,
]);
const isBlank = (char: string): boolean => BLANKS.has(char.charCodeAt(0));
// The characters that are a Rust token of their own.
const PUNCTUATION: ReadonlySet<string> = new Set(";,.(){}[]@#~?:$=!<>-&|+*/^%");
const HEX = /^[0-9a-fA-F]$/;
const DIGIT = /^[0-9]$/;
const ESCAPES: Readonly<Record<string, string>> = {
	n: "\n",
	r: "\r",
	t: "\t",
	"\\": "\\",
	"0": "\0",
	"'": "'",
	'"': '"',
};

function codePoint(text: string, at: number): string {
	const code = text.codePointAt(at);
	return code === undefined ? "" : String.fromCodePoint(code);
}

const startsIdent = (char: string): boolean => char !== "" && IDENT_START.test(char);
const continuesIdent = (char: string): boolean => char !== "" && IDENT_CONTINUE.test(char);

function identEnd(text: string, from: number): number {
	let at = from;
	while (continuesIdent(codePoint(text, at))) at += codePoint(text, at).length;
	return at;
}

function lineEnd(text: string, from: number): number {
	const end = text.indexOf("\n", from);
	return end < 0 ? text.length : end;
}

// Past a block comment, which nests in Rust.
function commentEnd(text: string, from: number): number {
	let depth = 0;
	let at = from;
	while (at < text.length) {
		if (text.startsWith("/*", at)) {
			depth += 1;
			at += 2;
		} else if (text.startsWith("*/", at)) {
			depth -= 1;
			at += 2;
			if (depth === 0) return at;
		} else at += 1;
	}
	return text.length;
}

// A doc comment: ///, //!, /** */ or /*! */ (not ////, /*** or /**/), with what follows its marker.
// A block comment's text keeps its lines' leading * when not every line has one; `raw` keeps them
// all, as rustc does where its lines' stars aren't in one column or a line has none.
interface DocComment {
	readonly text: string;
	readonly raw?: string;
}

// A block doc comment's lines with their leading blanks and one * dropped where each line that
// holds anything has one, the first line apart unless it has one too.
function blockText(inside: string): string {
	const lines = inside.split("\n");
	const from = /^[ \t]*\*/.test(lines[0] ?? "") ? 0 : 1;
	const rest = lines.slice(from).filter((line) => line.trim() !== "");
	if (rest.length === 0 || !rest.every((line) => /^[ \t]*\*/.test(line))) return inside;
	return lines.map((line, at) => (at < from ? line : line.replace(/^[ \t]*\*/, ""))).join("\n");
}

// The next token's start, past whitespace and comments; each doc comment goes to `docs`.
function trivia(text: string, from: number, docs: DocComment[]): number {
	let at = from;
	while (at < text.length) {
		if (isBlank(text.charAt(at))) at += 1;
		else if (text.startsWith("//", at)) {
			const end = lineEnd(text, at);
			const mark = text.charAt(at + 2);
			if (mark === "!" || (mark === "/" && text.charAt(at + 3) !== "/")) {
				docs.push({ text: text.slice(at + 3, end) });
			}
			at = end;
		} else if (text.startsWith("/*", at)) {
			const end = commentEnd(text, at);
			const mark = text.charAt(at + 2);
			if (mark === "!" || (mark === "*" && !"*/".includes(text.charAt(at + 3)))) {
				const closed = text.startsWith("*/", end - 2) && end - 2 >= at + 3;
				const inside = text.slice(at + 3, closed ? end - 2 : end);
				const starless = blockText(inside);
				const raw = starless === inside ? {} : { raw: inside };
				docs.push({ text: starless, ...raw });
			}
			at = end;
		} else break;
	}
	return at;
}

// The next token's start: past whitespace, line comments and block comments.
function skipTrivia(text: string, from: number): number {
	let at = from;
	while (at < text.length) {
		if (isBlank(text.charAt(at))) at += 1;
		else if (text.startsWith("//", at)) at = lineEnd(text, at);
		else if (text.startsWith("/*", at)) at = commentEnd(text, at);
		else break;
	}
	return at;
}

interface Scanned {
	readonly value: string;
	readonly end: number;
	// Whether the literal's own closing quote ended it, rather than `limit`.
	readonly closed: boolean;
	// Whether rustc's lexer ends the literal elsewhere: it runs to the text's end, where rustc stops,
	// or a \u{ escape's } is missing or comes past the next quote, where rustc ends it.
	readonly misread: boolean;
}

// A quoted literal's value with its escapes decoded, from just after the opening quote. It ends
// at `limit` when no closing quote comes first.
function escaped(text: string, from: number, quote: string, limit: number = text.length): Scanned {
	let value = "";
	let at = from;
	let misread = false;
	while (at < limit) {
		const char = text.charAt(at);
		if (char === quote) return { value, end: at + 1, closed: true, misread };
		if (char !== "\\") {
			value += char;
			at += 1;
			continue;
		}
		const next = text.charAt(at + 1);
		const simple = ESCAPES[next];
		if (simple !== undefined) {
			value += simple;
			at += 2;
		} else if (next === "x" && HEX.test(text.charAt(at + 2)) && HEX.test(text.charAt(at + 3))) {
			value += String.fromCharCode(Number.parseInt(text.slice(at + 2, at + 4), 16));
			at += 4;
		} else if (next === "u" && text.charAt(at + 2) === "{") {
			const close = text.indexOf("}", at + 3);
			const quoted = text.indexOf(quote, at + 3);
			// rustc's lexer ends the literal at its next quote, whatever the escape holds.
			if (close < 0 || (quoted >= 0 && quoted < close)) {
				misread = true;
				at += 2;
				continue;
			}
			const digits = text.slice(at + 3, close).replaceAll("_", "");
			const code = /^[0-9a-fA-F]{1,6}$/.test(digits) ? Number.parseInt(digits, 16) : -1;
			const scalar = code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
			if (scalar) value += String.fromCodePoint(code);
			at = close + 1;
		} else if (next === "\n" || next === "\r") {
			// A line continuation: the line break and the whitespace after it are dropped.
			at += 1;
			while (at < limit && " \t\n\r".includes(text.charAt(at))) at += 1;
		} else {
			value += next;
			at += 2;
		}
	}
	return { value, end: limit, closed: false, misread: limit === text.length };
}

// A raw literal (r"…", r#"…"#, br"…", cr"…") from the first # or quote after its prefix; null when
// what follows isn't one.
function rawString(text: string, from: number): Scanned | null {
	let at = from;
	while (text.charAt(at) === "#") at += 1;
	if (text.charAt(at) !== '"') return null;
	const closer = `"${"#".repeat(at - from)}`;
	const end = text.indexOf(closer, at + 1);
	return end < 0
		? { value: text.slice(at + 1), end: text.length, closed: false, misread: true }
		: { value: text.slice(at + 1, end), end: end + closer.length, closed: true, misread: false };
}

// After a quote: a char literal ('a', '\'', '\u{41}'), else a lifetime or label ('a, 'static).
// rustc reads any other quote as a char literal's start, up to the next quote whatever comes
// between, so these are marked misread: what this reader takes for a lone quote, a lifetime a quote
// follows right away ('ab'), and after b (`byte`) anything but a byte literal (b'a"').
function afterQuote(text: string, at: number, tokens: Token[], byte = false): number {
	if (text.charAt(at + 1) === "\\") {
		const limit = Math.min(text.length, at + 16);
		const char = escaped(text, at + 1, "'", limit);
		if (char.closed) {
			tokens.push(misreadIf(token("char", char.value), char.misread));
			return char.end;
		}
	}
	const char = codePoint(text, at + 1);
	if (char !== "" && char !== "\\" && text.charAt(at + 1 + char.length) === "'") {
		tokens.push(token("char", char));
		return at + 2 + char.length;
	}
	if (startsIdent(char)) {
		const raw = text.startsWith("r#", at + 1) && startsIdent(codePoint(text, at + 3));
		const end = identEnd(text, raw ? at + 3 : at + 1);
		const name = token("lifetime", text.slice(raw ? at + 3 : at + 1, end), raw);
		tokens.push(misreadIf(name, byte || text.charAt(end) === "'"));
		return end;
	}
	tokens.push(misreadIf(token("punct", "'"), true));
	return at + 1;
}

const RAW_PREFIXES = new Set(["r", "br", "cr"]);
const QUOTED_PREFIXES = new Set(["b", "c"]);

// rustc reads an identifier in NFC, so a module's name names its files and folder in NFC.
const identName = (written: string): string => written.normalize("NFC");

// A string literal its letters prefix: c and cr make a C string.
const prefixed = (prefix: string, value: string): Token =>
	prefix.startsWith("c") ? { ...token("string", value), cString: true } : token("string", value);

// An identifier, r#identifier, or a literal its letters prefix: r"…", b"…", br"…", c"…", b'…'.
function identifier(text: string, at: number, tokens: Token[]): number {
	const end = identEnd(text, at);
	const name = text.slice(at, end);
	const next = text.charAt(end);
	if (name === "r" && next === "#" && startsIdent(codePoint(text, end + 1))) {
		const rawEnd = identEnd(text, end + 1);
		tokens.push(token("ident", identName(text.slice(end + 1, rawEnd)), true));
		return rawEnd;
	}
	if (RAW_PREFIXES.has(name) && (next === '"' || next === "#")) {
		const raw = rawString(text, end);
		if (raw !== null) {
			tokens.push(misreadIf(prefixed(name, raw.value), raw.misread));
			return raw.end;
		}
	}
	if (QUOTED_PREFIXES.has(name) && next === '"') {
		const quoted = escaped(text, end + 1, '"');
		tokens.push(misreadIf(prefixed(name, quoted.value), quoted.misread));
		return quoted.end;
	}
	if (name === "b" && next === "'") return afterQuote(text, end, tokens, true);
	tokens.push(token("ident", identName(name)));
	return end;
}

interface NumberLiteral {
	readonly end: number;
	// Whether its exponent has no digit but underscores.
	readonly emptyExponent: boolean;
}

// A number literal as rustc 1.95.0's lexer reads one, from its first digit: its digits, past a 0b,
// 0o or 0x base (decimal digits after b and o, as rustc takes them; with none, the base ends it);
// then a fraction, a . that no other . and no name follows, with its digits; then an exponent, an
// e or E, a + or - or neither, and its digits; and last its suffix, a name. Nothing past the suffix
// is part of it: a . there starts a token of its own, and a number after it is read as one. Where
// the exponent has no digit, rustc reads the sign and the name after it into the number, as its
// suffix, so an r#" there opens no raw string; it refuses such a number, and reads on past it.
function numberLiteral(text: string, from: number): NumberLiteral {
	let at = from + 1;
	const digits = (digit: RegExp): boolean => {
		let found = false;
		for (; digit.test(text.charAt(at)) || text.charAt(at) === "_"; at += 1) {
			found ||= text.charAt(at) !== "_";
		}
		return found;
	};
	const ended = (emptyExponent: boolean): NumberLiteral => ({
		end: startsIdent(codePoint(text, at)) ? identEnd(text, at) : at,
		emptyExponent,
	});
	const base = text.charAt(at);
	if (text.charAt(from) === "0" && (base === "b" || base === "o" || base === "x")) {
		at += 1;
		if (!digits(base === "x" ? HEX : DIGIT)) return ended(false);
	} else digits(DIGIT);
	const fraction = codePoint(text, at + 1);
	if (text.charAt(at) === "." && fraction !== "." && !startsIdent(fraction)) {
		at += 1;
		if (!DIGIT.test(text.charAt(at))) return ended(false);
		digits(DIGIT);
	}
	if (text.charAt(at) !== "e" && text.charAt(at) !== "E") return ended(false);
	at += 1;
	if (text.charAt(at) === "+" || text.charAt(at) === "-") at += 1;
	return ended(!digits(DIGIT));
}

// Where a source's text starts: past a byte order mark, which rustc drops.
const textStart = (text: string): number => (text.charCodeAt(0) === 0xfeff ? 1 : 0);

// Whether a source's first line starts #! but isn't an inner attribute's #![ with only blanks
// between. rustc skips such a line as a shebang unless the next token past blanks and plain
// comments is [, and a doc comment there is a token: these checks refuse every such line.
function shebangLine(text: string): boolean {
	const start = textStart(text);
	if (!text.startsWith("#!", start)) return false;
	let at = start + 2;
	while (at < text.length && isBlank(text.charAt(at))) at += 1;
	return text.charAt(at) !== "[";
}

// Whether a source opens with a frontmatter fence: three dashes or more, past a shebang line and
// blanks. rustc 1.95.0 skips such a block to its closing fence, and refuses the feature only after
// it has loaded the modules and read the includes the rest of the file names.
function frontmatter(text: string): boolean {
	let at = textStart(text);
	if (shebangLine(text)) at = lineEnd(text, at);
	while (at < text.length && isBlank(text.charAt(at))) at += 1;
	return text.startsWith("---", at);
}

function delimiter(char: string): TokenKind {
	if (char === "(" || char === "[" || char === "{") return "open";
	if (char === ")" || char === "]" || char === "}") return "close";
	return "punct";
}

// The tokens rustc ends with a quote, after which it reads a name as the literal's suffix.
const QUOTED: ReadonlySet<TokenKind> = new Set(["string", "char"]);

function tokenize(text: string, docs: DocComment[]): Token[] {
	const tokens: Token[] = [];
	let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;
	// A first line starting #! is a shebang unless its next token is [ (an inner attribute).
	if (text.startsWith("#!", at) && text.charAt(skipTrivia(text, at + 2)) !== "[") {
		at = lineEnd(text, at);
	}
	for (;;) {
		at = trivia(text, at, docs);
		if (at >= text.length) return tokens;
		const char = codePoint(text, at);
		if (char === '"') {
			const quoted = escaped(text, at + 1, '"');
			tokens.push(misreadIf(token("string", quoted.value), quoted.misread));
			at = quoted.end;
		} else if (char === "'") {
			at = afterQuote(text, at, tokens);
		} else if (char >= "0" && char <= "9") {
			const number = numberLiteral(text, at);
			tokens.push(misreadIf(token("number", text.slice(at, number.end)), number.emptyExponent));
			at = number.end;
		} else if (startsIdent(char)) {
			at = identifier(text, at, tokens);
		} else {
			// From edition 2024 on, rustc reads # and a quote as a reserved string's start, whose own
			// suffix comes after its closing #s.
			const guarded = char === "#" && text.charAt(at + 1) === '"';
			const item = token(PUNCTUATION.has(char) ? delimiter(char) : "unknown", char);
			tokens.push(misreadIf(item, guarded));
			at += char.length;
		}
		// rustc reads a name right after a quoted literal as its suffix, so an r#, b" or c" there opens
		// no literal of its own.
		const last = tokens.at(-1);
		if (last !== undefined && QUOTED.has(last.kind)) {
			tokens[tokens.length - 1] = misreadIf(last, startsIdent(codePoint(text, at)));
		}
	}
}

interface Tree {
	readonly tokens: readonly Token[];
	// For an open token, its closing token's index (tokens.length when it never closes).
	readonly close: readonly number[];
	// For every token, the innermost open token around it (-1 at the top level).
	readonly parent: readonly number[];
	readonly docs: readonly DocComment[];
}

function parse(text: string): Tree {
	const docs: DocComment[] = [];
	const tokens = tokenize(text, docs);
	const close = tokens.map(() => tokens.length);
	const parent = tokens.map(() => -1);
	const open: number[] = [];
	tokens.forEach((item, at) => {
		parent[at] = open.at(-1) ?? -1;
		if (item.kind === "open") open.push(at);
		else if (item.kind === "close") {
			const start = open.pop();
			if (start !== undefined) close[start] = at;
			parent[at] = open.at(-1) ?? -1;
		}
	});
	return { tokens, close, parent, docs };
}

const isPunct = (item: Token | undefined, char: string): boolean =>
	item?.kind === "punct" && item.text === char;
const isOpen = (item: Token | undefined, char: string): boolean =>
	item?.kind === "open" && item.text === char;
const isName = (item: Token | undefined, name: string): boolean =>
	item?.kind === "ident" && item.text === name;
const isKeyword = (item: Token | undefined, name: string): boolean =>
	isName(item, name) && item?.raw === false;
const closeOf = (tree: Tree, open: number): number => tree.close[open] ?? tree.tokens.length;

// name!(…), name![…] or name!{…} at `at`, whatever path leads to it: the group's open token, or -1.
function macroGroup(tree: Tree, at: number, names: ReadonlySet<string>): number {
	const item = tree.tokens[at];
	if (item?.kind !== "ident" || !names.has(item.text) || !isPunct(tree.tokens[at + 1], "!")) {
		return -1;
	}
	return tree.tokens[at + 2]?.kind === "open" ? at + 2 : -1;
}

interface Joined {
	readonly text: string;
	// false when a piece isn't a literal (env!, a constant), whose text isn't known here.
	readonly complete: boolean;
	readonly pieces: number;
}

const CONCAT = new Set(["concat"]);

// What concat!(…) makes of its literal pieces, nested concat! included.
function concatText(tree: Tree, open: number, depth: number): Joined {
	return literalText(tree, open + 1, closeOf(tree, open), depth);
}

// What the comma-separated literal pieces from `from` up to `end` make, nested concat! included.
function literalText(tree: Tree, from: number, end: number, depth: number): Joined {
	let text = "";
	let complete = true;
	let pieces = 0;
	for (let at = from; at < end; at++) {
		const item = tree.tokens[at];
		if (item === undefined || isPunct(item, ",")) continue;
		const nested = depth < 16 ? macroGroup(tree, at, CONCAT) : -1;
		const number = item.kind === "number" ? concatNumber(item) : null;
		if (nested >= 0) {
			const inner = concatText(tree, nested, depth + 1);
			text += inner.text;
			pieces += inner.pieces;
			complete &&= inner.complete;
			at = closeOf(tree, nested);
		} else if (number !== null) {
			text += number;
			pieces += 1;
		} else if (
			item.kind === "string" ||
			item.kind === "char" ||
			isKeyword(item, "true") ||
			isKeyword(item, "false")
		) {
			text += item.text;
			pieces += 1;
		} else if (isPunct(item, "-") && tree.tokens[at + 1]?.kind === "number") {
			text += "-";
		} else {
			complete = false;
			if (item.kind === "open") at = closeOf(tree, at);
		}
	}
	return { text, complete, pieces };
}

// The value after the `=` at `at`: a string literal or concat! of literals, else null.
function valueAfter(tree: Tree, at: number): string | null {
	if (!isPunct(tree.tokens[at], "=")) return null;
	const value = tree.tokens[at + 1];
	if (value?.kind === "string") return value.text;
	const group = macroGroup(tree, at + 1, CONCAT);
	if (group < 0) return null;
	const joined = concatText(tree, group, 0);
	return joined.complete ? joined.text : null;
}

interface Attribute {
	readonly inner: boolean;
	// The [ and ] tokens.
	readonly open: number;
	readonly close: number;
	// The last segment of its path (cfg, path, cfg_attr…), and the token after the path.
	readonly name: string;
	readonly after: number;
}

// The attribute #[…] or #![…] starting at `at`, or null.
function attributeAt(tree: Tree, at: number): Attribute | null {
	if (!isPunct(tree.tokens[at], "#")) return null;
	const inner = isPunct(tree.tokens[at + 1], "!");
	const open = at + (inner ? 2 : 1);
	if (!isOpen(tree.tokens[open], "[")) return null;
	const pathSeparator = (from: number): boolean =>
		isPunct(tree.tokens[from], ":") && isPunct(tree.tokens[from + 1], ":");
	let after = pathSeparator(open + 1) ? open + 3 : open + 1;
	let name = "";
	for (let item = tree.tokens[after]; item?.kind === "ident"; item = tree.tokens[after]) {
		name = item.text;
		after += 1;
		if (!pathSeparator(after)) break;
		after += 2;
	}
	return { inner, open, close: closeOf(tree, open), name, after };
}

// Each attribute a cfg_attr group applies: the first token of each item after its predicate, the
// items of a cfg_attr among them included.
function cfgAttrItems(tree: Tree, open: number, visit: (at: number) => void, depth = 0): void {
	const end = closeOf(tree, open);
	const comma = (at: number): boolean => isPunct(tree.tokens[at], ",");
	for (
		let at = seek(tree, open + 1, end, comma) + 1;
		at < end;
		at = seek(tree, at, end, comma) + 1
	) {
		const nested = isName(tree.tokens[at], "cfg_attr") && isOpen(tree.tokens[at + 1], "(");
		if (nested && depth < 16) cfgAttrItems(tree, at + 1, visit, depth + 1);
		else visit(at);
	}
}

// A #[path] value, and whether it comes from cfg_attr, which applies it only when its predicate
// holds: rustc reads the module's default files otherwise.
export interface RustPath {
	readonly value: string;
	readonly conditional: boolean;
}

// Each attribute an attribute applies, by its name's token: itself, or each item of a cfg_attr and
// of a cfg_attr inside it, which apply only when the predicate holds. rustc reads unsafe(…) as the
// attribute inside it, so that one is visited, marked as wrapped.
function applied(
	tree: Tree,
	attribute: Attribute,
	visit: (at: number, conditional: boolean, wrapped: boolean) => void,
): void {
	const item = (at: number, conditional: boolean, wrapped: boolean, depth: number): void => {
		const group = isOpen(tree.tokens[at + 1], "(") && depth < 16;
		if (group && isName(tree.tokens[at], "unsafe")) item(at + 2, conditional, true, depth + 1);
		else if (group && isName(tree.tokens[at], "cfg_attr")) {
			cfgAttrItems(tree, at + 1, (inside) => item(inside, true, wrapped, depth + 1));
		} else visit(at, conditional, wrapped);
	};
	item(attribute.after - 1, false, false, 0);
}

// The files an attribute points a module at: #[path = "x"], and a path = "x" item of #[cfg_attr(…)]
// or of a cfg_attr inside it.
function attributePaths(tree: Tree, attribute: Attribute): RustPath[] {
	const paths: RustPath[] = [];
	applied(tree, attribute, (at, conditional) => {
		const value = isName(tree.tokens[at], "path") ? valueAfter(tree, at + 1) : null;
		if (value !== null) paths.push({ value, conditional });
	});
	return paths;
}

// Every string literal's value, escapes decoded: plain, raw, byte, raw byte and C strings. A
// concat! of literals also adds the text it makes.
function strings(tree: Tree): string[] {
	const values: string[] = [];
	tree.tokens.forEach((item, at) => {
		const group = macroGroup(tree, at, CONCAT);
		if (group >= 0) {
			const joined = concatText(tree, group, 0);
			if (joined.pieces > 1) values.push(joined.text);
		} else if (item.kind === "string") values.push(item.text);
	});
	return values;
}

const CFG = new Set(["cfg"]);
const CFG_SELECT = new Set(["cfg_match", "cfg_select"]);
// The names that make a cfg position, and those of them read as a bare group.
const CFG_WORDS = new Set(["cfg", "cfg_attr", "cfg_match", "cfg_select"]);
const GROUPED = new Set(["cfg", "cfg_attr"]);
const BUILD_CFG = /rustc-(?:check-)?cfg/i;
const BUILD_CFGS = /rustc-(?:check-)?cfg/gi;
const BUILD_CFG_KEYS = ["rustc-cfg", "rustc-check-cfg"];
// A format string's placeholder, whose text the first group holds; {{ and }} are escaped braces.
const PLACEHOLDER = /\{\{|\}\}|\{([^{}]*)\}/g;

// Whether text ends with cargo: or cargo::, alone or with the start of a cfg directive's key, which
// another print finishes.
function splitKey(value: string): boolean {
	const text = value.toLowerCase();
	const at = text.lastIndexOf("cargo:");
	if (at < 0) return false;
	const rest = text.slice(at + "cargo:".length).replace(/^:/, "");
	const started = (key: string): boolean => key.length > rest.length && key.startsWith(rest);
	return BUILD_CFG_KEYS.some(started);
}

// Whether a directive's key, after cargo: or cargo:: and up to its =, holds a format placeholder,
// which an argument fills.
function filledKey(value: string): boolean {
	const text = value.toLowerCase();
	for (let at = text.indexOf("cargo:"); at >= 0; at = text.indexOf("cargo:", at + 1)) {
		const key =
			text
				.slice(at + "cargo:".length)
				.replace(/^:/, "")
				.split(/[=\n]/)[0] ?? "";
		if ([...key.matchAll(PLACEHOLDER)].some(([, hole]) => hole !== undefined)) return true;
	}
	return false;
}

// Each directive's value in `rest`, a directive text from just past its first key: the first's and
// each later key's, up to its line end, which is -1 where no line end follows it in the text.
function directiveValues(rest: string): { readonly value: string; readonly end: number }[] {
	const keys = [...rest.matchAll(BUILD_CFGS)];
	const starts = [0, ...keys.map((key) => key.index + key[0].length)];
	return starts.map((from) => {
		const end = rest.indexOf("\n", from);
		return { value: rest.slice(from, end < 0 ? rest.length : end), end };
	});
}

// The prints that end the line after their format string's text.
const LINE_PRINTS = new Set(["println", "eprintln", "writeln"]);
// The format macros whose format string is their first argument, and those whose is the next, after
// a writer.
const FORMATS = new Set([
	"println",
	"print",
	"eprintln",
	"eprint",
	"format",
	"format_args",
	"panic",
]);
const WRITES = new Set(["writeln", "write"]);

// A float literal without its underscores: the text concat! prints, and its suffix.
const FLOAT = /^(\d+(?:\.\d+)?(?:[eE]\d+)?)(?:f16|f32|f64|f128)?$/;

// What concat! prints for a number literal: an integer by its value in decimal, with no prefix,
// underscore or suffix, and a float as it is written, with no underscore or suffix; null for one
// these checks can't read.
function concatNumber(item: Token): string | null {
	return printed(item) ?? FLOAT.exec(item.text.replaceAll("_", ""))?.[1] ?? null;
}

// What a format placeholder prints for a literal: a string's or char's text, true or false, or an
// integer in decimal; null for a float, whose printing these checks don't follow.
function printed(item: Token): string | null {
	if (item.kind !== "number") return item.text;
	const integer = /^(0x[0-9a-f]+|0o[0-7]+|0b[01]+|[0-9]+)(?:[iu](?:8|16|32|64|128|size))?$/i.exec(
		item.text.replaceAll("_", ""),
	);
	return integer?.[1] === undefined ? null : BigInt(integer[1]).toString();
}

// From `from`, the first token `found` takes, whole groups skipped; `to` when none comes first.
function seek(tree: Tree, from: number, to: number, found: (at: number) => boolean): number {
	let at = from;
	while (at < to && !found(at))
		at = tree.tokens[at]?.kind === "open" ? closeOf(tree, at) + 1 : at + 1;
	return Math.min(at, to);
}

// Whether the name at `at` is called as a method or a path's function, or is a function being
// declared: it follows ., :: or fn.
function called(tree: Tree, at: number): boolean {
	const before = tree.tokens[at - 1];
	if (isPunct(before, ".") || isKeyword(before, "fn")) return true;
	return isPunct(before, ":") && isPunct(tree.tokens[at - 2], ":");
}

const literal = (item: Token | undefined): boolean =>
	item?.kind === "string" ||
	item?.kind === "char" ||
	item?.kind === "number" ||
	isKeyword(item, "true") ||
	isKeyword(item, "false");

interface CfgReading {
	readonly names: string[];
	readonly unknown: number;
}

// Every name and string in a cfg position, in order: #[cfg(…)] and #![cfg(…)] whatever the
// attribute's path, cfg! in any delimiter, a bare cfg(…) group, cfg_attr's predicate (the attributes
// after it are read like any other tokens, so a cfg or cfg_attr group among them, at any depth, is
// read too), the predicates before => in cfg_select! and cfg_match! arms, whose bodies are skipped,
// and the text after rustc-cfg or rustc-check-cfg in a string or a concat! of literals, with the
// other strings of the call it sits in. cfg_if!'s conditions are #[cfg(…)] attributes. A position
// whose cfg is chosen elsewhere counts as unknown: a $ in a cfg position, which a macro's caller
// fills, and a directive that ends right after its key or part way into it (kept in a constant or
// printed in pieces), or whose placeholder a name fills, or the call's arguments when they aren't
// all literals, or no macro call. A macro may also put its tokens in a cfg position: in a macro call's
// arguments and a macro's definition, a cfg or cfg_attr group is read whatever comes before it, and a
// cfg, cfg_attr, cfg_select or cfg_match that no rule here reads counts as unknown, as does a macro
// called by a metavariable's name, which may be cfg!.
function cfgReading(tree: Tree, bodies: readonly (readonly [number, number])[]): CfgReading {
	const found: string[] = [];
	let unknown = 0;
	const inMacro = (at: number): boolean => {
		if (within(bodies, at)) return true;
		for (let group = tree.parent[at] ?? -1; group >= 0; group = tree.parent[group] ?? -1) {
			const call = isPunct(tree.tokens[group - 1], "!") && tree.tokens[group - 2]?.kind === "ident";
			if (call) return true;
		}
		return false;
	};
	// The groups already read, each once.
	const read = new Set<number>();
	const comma = (at: number): boolean => isPunct(tree.tokens[at], ",");
	const names = (from: number, to: number): void => {
		for (let at = from; at < to; at++) {
			const item = tree.tokens[at];
			if (item?.kind === "open") read.add(at);
			else if (item?.kind === "ident" || item?.kind === "string") found.push(item.text);
			else if (isPunct(item, "$")) unknown += 1;
		}
	};
	const cfg = (open: number): void => {
		if (read.has(open)) return;
		read.add(open);
		names(open + 1, closeOf(tree, open));
	};
	// A cfg_attr group's predicate: its tokens up to the first comma outside a group.
	const cfgAttr = (open: number): void => {
		if (read.has(open)) return;
		read.add(open);
		const end = closeOf(tree, open);
		names(open + 1, seek(tree, open + 1, end, comma));
	};
	// Each arm's predicate, up to its =>; its body (a brace group, or the tokens up to the next comma
	// outside a group) is skipped.
	const arms = (open: number): void => {
		const end = closeOf(tree, open);
		const arrow = (at: number): boolean =>
			isPunct(tree.tokens[at], "=") && isPunct(tree.tokens[at + 1], ">");
		for (let at = open + 1; at < end; ) {
			const body = seek(tree, at, end, arrow);
			names(at, body);
			at = isOpen(tree.tokens[body + 2], "{")
				? closeOf(tree, body + 2) + 1
				: seek(tree, body + 2, end, comma);
			if (comma(at)) at += 1;
		}
	};
	// The token the format string of the format macro call `group` starts at, past a writer's
	// argument; -1 for a group that is no such call.
	const formatAt = (group: number): number => {
		const name = tree.tokens[group - 2];
		const call = group >= 0 && isPunct(tree.tokens[group - 1], "!") && name?.kind === "ident";
		if (call && FORMATS.has(name.text)) return group + 1;
		if (call && WRITES.has(name.text))
			return seek(tree, group + 1, closeOf(tree, group), comma) + 1;
		return -1;
	};
	// The text the format macro call `group` makes of its format string `value`, which ends at token
	// `last`, when each argument after it is one literal: {} takes the next argument and {N} the Nth,
	// and {{ and }} are braces. null for a placeholder these checks can't fill: a name, a format spec,
	// an argument that isn't there, or one that isn't a literal they print.
	const formatted = (group: number, last: number, value: string): string | null => {
		const end = closeOf(tree, group);
		const values: string[] = [];
		for (let from = last + 1; from < end; ) {
			if (comma(from)) from += 1;
			else {
				const to = seek(tree, from, end, comma);
				const item = tree.tokens[from];
				const text = to === from + 1 && item !== undefined && literal(item) ? printed(item) : null;
				if (text === null) return null;
				values.push(text);
				from = to;
			}
		}
		let next = 0;
		let unfilled = false;
		const text = value.replace(PLACEHOLDER, (whole: string, hole: string | undefined) => {
			if (hole === undefined) return whole.charAt(0);
			const index = hole === "" ? next++ : /^\d+$/.test(hole) ? Number(hole) : -1;
			const filling = values[index];
			if (filling === undefined) unfilled = true;
			return filling ?? "";
		});
		return unfilled ? null : text;
	};
	// Whether each directive of a text whose tokens start at `first` ends its line, the text from
	// just past its first key being `rest`: a line end follows its value in the text, or the text is
	// the format string of a print that ends the line. Anywhere else (print!, write!, an argument, a
	// constant) the next print may go on with the last value.
	const ended = (group: number, first: number, rest: string): boolean => {
		if (directiveValues(rest).every(({ end }) => end >= 0)) return true;
		return LINE_PRINTS.has(tree.tokens[group - 2]?.text ?? "") && first === formatAt(group);
	};
	// Whether a directive of the text from just past its first key, `rest`, has no value: nothing,
	// or only =, before its line end.
	const empty = (rest: string): boolean =>
		directiveValues(rest).some(({ value }) => /^=?$/.test(value.trim()));
	// A directive's text, which spans tokens `first` to `last`: a string, or a concat! of literals.
	// It counts as unknown once, whichever of the forms this reader can't spell any directive it
	// holds takes; the word is looked for in the whole text past its first key.
	const directive = (first: number, last: number, value: string): void => {
		const group = tree.parent[first] ?? -1;
		let unread = splitKey(value) || filledKey(value);
		const key = BUILD_CFG.exec(value);
		if (key !== null) {
			const written = value.slice(key.index + key[0].length);
			const holes = [...written.matchAll(PLACEHOLDER)].flatMap(([, hole]) =>
				hole === undefined ? [] : [hole],
			);
			// The value as a format macro prints it, with the literals that fill it; written so elsewhere.
			const made = first === formatAt(group) ? formatted(group, last, value) : null;
			const printedKey = made === null ? null : BUILD_CFG.exec(made);
			const rest =
				made === null || printedKey === null
					? written
					: made.slice(printedKey.index + printedKey[0].length);
			found.push(rest);
			const holed = holes.length > 0 && made === null;
			unread ||= empty(rest) || holed || !ended(group, first, rest);
			for (let other = group + 1; group >= 0 && other < closeOf(tree, group); other++) {
				const item = tree.tokens[other];
				if ((other < first || other > last) && item?.kind === "string") found.push(item.text);
			}
		}
		if (unread) unknown += 1;
	};
	tree.tokens.forEach((item, at) => {
		const attribute = attributeAt(tree, at);
		if (attribute !== null && isOpen(tree.tokens[attribute.after], "(")) {
			if (attribute.name === "cfg") cfg(attribute.after);
			else if (attribute.name === "cfg_attr") cfgAttr(attribute.after);
		}
		const macro = macroGroup(tree, at, CFG);
		if (macro >= 0) cfg(macro);
		const select = macroGroup(tree, at, CFG_SELECT);
		if (select >= 0) arms(select);
		if (item.kind === "ident" && CFG_WORDS.has(item.text)) {
			const placed = inMacro(at);
			const grouped =
				isOpen(tree.tokens[at + 1], "(") && (placed || !called(tree, at)) && GROUPED.has(item.text);
			const metavariable = isPunct(tree.tokens[at - 1], "$");
			if (grouped && item.text === "cfg") cfg(at + 1);
			else if (grouped) cfgAttr(at + 1);
			// A macro gets the word apart from the group or ! after it, which it may drop.
			if (placed && !metavariable) unknown += 1;
		}
		// $name! and its delimiter, as a call: $a != $b is no call.
		const call = isPunct(tree.tokens[at + 2], "!") && tree.tokens[at + 3]?.kind === "open";
		if (isPunct(item, "$") && tree.tokens[at + 1]?.kind === "ident" && call) unknown += 1;
		if (item.kind === "string") directive(at, at, item.text);
		const joined = macroGroup(tree, at, CONCAT);
		if (joined >= 0) {
			const pieces = concatText(tree, joined, 0);
			if (pieces.complete) directive(at, closeOf(tree, joined), pieces.text);
		}
	});
	return { names: found, unknown };
}

export interface ModParent {
	readonly name: string;
	readonly paths: readonly RustPath[];
}

export interface ModDecl {
	// The module's name, without r#.
	readonly name: string;
	// mod name { … }, rather than mod name; (whose file the compiler loads).
	readonly inline: boolean;
	// Its #[path] values, those inside cfg_attr included.
	readonly paths: readonly RustPath[];
	// The inline modules around it, outermost first.
	readonly parents: readonly ModParent[];
}

// The groups that hold a macro's definition: a macro_rules! NAME group, and a macro NAME item's
// argument and body groups. What is written there expands where the macro is called.
function macroBodies(tree: Tree): (readonly [number, number])[] {
	const ranges: (readonly [number, number])[] = [];
	tree.tokens.forEach((item, at) => {
		const rules = isName(item, "macro_rules") && isPunct(tree.tokens[at + 1], "!");
		if (rules && tree.tokens[at + 2]?.kind === "ident" && tree.tokens[at + 3]?.kind === "open") {
			ranges.push([at + 3, closeOf(tree, at + 3)]);
		} else if (isKeyword(item, "macro") && tree.tokens[at + 1]?.kind === "ident") {
			let close = tree.tokens[at + 2]?.kind === "open" ? closeOf(tree, at + 2) : -1;
			if (isOpen(tree.tokens[at + 2], "(") && isOpen(tree.tokens[close + 1], "{")) {
				close = closeOf(tree, close + 1);
			}
			if (close >= 0) ranges.push([at + 2, close]);
		}
	});
	return ranges;
}

const within = (ranges: readonly (readonly [number, number])[], at: number): boolean =>
	ranges.some(([open, close]) => at > open && at < close);

// Every mod declaration at item level, inline or not, with the #[path] values on it and the inline
// modules around it: a file's top level and inline module bodies, at any depth. A file module
// anywhere else (a block, a macro call's arguments) marks the file "nested-module", one in a macro's
// definition "macro-definition", and so does a #[path] attribute there; an inner #![path] and a
// #[path] value that isn't a literal or a concat! of literals mark it "path-attribute". An inline
// module elsewhere names no file and is kept, around nothing.
function modules(
	tree: Tree,
	bodies: readonly (readonly [number, number])[],
	unsupported: UnsupportedForm[],
): ModDecl[] {
	const decls: ModDecl[] = [];
	const enclosing: { readonly parent: ModParent; readonly open: number; readonly close: number }[] =
		[];
	let paths: RustPath[] = [];
	for (let at = 0; at < tree.tokens.length; at++) {
		while ((enclosing.at(-1)?.close ?? Number.POSITIVE_INFINITY) <= at) enclosing.pop();
		const item = tree.tokens[at];
		const attribute = attributeAt(tree, at);
		if (attribute !== null) {
			let path = false;
			let unread = false;
			// A path inside unsafe(…) rustc reads before it refuses the attribute: these checks refuse it.
			applied(tree, attribute, (name, _conditional, wrapped) => {
				if (!isName(tree.tokens[name], "path")) return;
				path = true;
				unread ||= wrapped || valueAfter(tree, name + 1) === null;
			});
			if (path && within(bodies, at)) unsupported.push("macro-definition");
			else if (path && (attribute.inner || unread)) unsupported.push("path-attribute");
			else if (!attribute.inner) paths.push(...attributePaths(tree, attribute));
			at = attribute.close;
			continue;
		}
		if (isKeyword(item, "pub")) {
			if (isOpen(tree.tokens[at + 1], "(")) at = closeOf(tree, at + 1);
			continue;
		}
		// rustc parses unsafe before mod, and refuses the form only once it has read the module's file.
		if (isKeyword(item, "unsafe") && isKeyword(tree.tokens[at + 1], "mod")) continue;
		const named = isPunct(tree.tokens[at + 1], "$") ? at + 2 : at + 1;
		const name = tree.tokens[named];
		const inline = isOpen(tree.tokens[named + 1], "{");
		if (
			isKeyword(item, "mod") &&
			name?.kind === "ident" &&
			(inline || isPunct(tree.tokens[named + 1], ";"))
		) {
			const group = tree.parent[at] ?? -1;
			const level = group < 0 || enclosing.at(-1)?.open === group;
			if (within(bodies, at)) {
				if (!inline) unsupported.push("macro-definition");
			} else if (!level && !inline) unsupported.push("nested-module");
			else if (named === at + 1) {
				const parents = level ? enclosing.map(({ parent }) => parent) : [];
				decls.push({ name: name.text, inline, paths, parents });
				if (inline && level) {
					const open = named + 1;
					enclosing.push({ parent: { name: name.text, paths }, open, close: closeOf(tree, open) });
				}
			}
			at = named;
		}
		paths = [];
	}
	return decls;
}

const INCLUDES = new Set(["include", "include_str", "include_bytes"]);

export interface RustInclude {
	// include, include_str or include_bytes.
	readonly macro: string;
	// Where the value is read from: the folder of the file that holds the call; the crate's manifest
	// folder, for concat!(env!("CARGO_MANIFEST_DIR"), …), whose value is the tail after it, starting
	// with / or \; or Cargo's build output folder, for concat!(env!("OUT_DIR"), …).
	readonly from: "file" | "manifest" | "out-dir";
	readonly value: string;
}

const ENV = new Set(["env"]);
const ANCHORS: ReadonlyMap<string, "manifest" | "out-dir"> = new Map([
	["CARGO_MANIFEST_DIR", "manifest"],
	["OUT_DIR", "out-dir"],
]);

// What an include macro's argument names, or null for an argument this reader can't place: a
// constant, another macro, env! of another name, option_env!, a second env!, a metavariable, more
// than one argument, or none.
function included(tree: Tree, open: number): Omit<RustInclude, "macro"> | null {
	const close = closeOf(tree, open);
	const last = isPunct(tree.tokens[close - 1], ",") ? close - 1 : close;
	const first = tree.tokens[open + 1];
	if (last === open + 2 && first?.kind === "string") return { from: "file", value: first.text };
	const group = macroGroup(tree, open + 1, CONCAT);
	if (group < 0 || closeOf(tree, group) !== last - 1) return null;
	const joined = concatText(tree, group, 0);
	if (joined.complete) return { from: "file", value: joined.text };
	const env = macroGroup(tree, group + 1, ENV);
	const name = tree.tokens[env + 1];
	if (env < 0 || closeOf(tree, env) !== env + 2 || name?.kind !== "string") return null;
	const from = ANCHORS.get(name.text);
	const end = closeOf(tree, group);
	if (from === undefined || !isPunct(tree.tokens[env + 3], ",")) return null;
	const tail = literalText(tree, env + 4, end, 0);
	if (!tail.complete || (from === "manifest" && !/^[\\/]/.test(tail.text))) return null;
	return { from, value: tail.text };
}

// The paths include!, include_str! and include_bytes! read, anywhere but a macro's definition, where
// one marks the file "macro-definition"; an argument this reader can't place marks it
// "include-argument".
function includes(
	tree: Tree,
	bodies: readonly (readonly [number, number])[],
	unsupported: UnsupportedForm[],
): RustInclude[] {
	const found: RustInclude[] = [];
	tree.tokens.forEach((item, at) => {
		const open = macroGroup(tree, at, INCLUDES);
		if (open < 0) return;
		if (within(bodies, at)) {
			unsupported.push("macro-definition");
			return;
		}
		const argument = included(tree, open);
		if (argument === null) unsupported.push("include-argument");
		else found.push({ macro: item.text, ...argument });
	});
	return found;
}

const RENAMED = new Set([...INCLUDES, "cfg", "cfg_select", "cfg_match"]);

// A use item that imports an include or cfg macro under another name, which this reader wouldn't
// know it by, marks the file "renamed-macro".
function renames(tree: Tree, unsupported: UnsupportedForm[]): void {
	const end = (at: number): boolean => isPunct(tree.tokens[at], ";");
	tree.tokens.forEach((item, at) => {
		if (!isKeyword(item, "use")) return;
		const stop = seek(tree, at + 1, tree.tokens.length, end);
		for (let name = at + 1; name < stop; name++) {
			const imported = tree.tokens[name];
			const alias = tree.tokens[name + 2];
			if (imported?.kind !== "ident" || !RENAMED.has(imported.text)) continue;
			const renamed = isKeyword(tree.tokens[name + 1], "as") && alias?.kind === "ident";
			if (renamed && alias.text !== imported.text) unsupported.push("renamed-macro");
		}
	});
}

// The macros this reader knows by name: the include, cfg, concat and env macros, and the print and
// format macros it reads a build script's directives through. A macro the crate defines or imports
// under one of these names replaces rustc's own wherever the source calls it by that name.
const TRUSTED = new Set([...RENAMED, "concat", "env", "option_env", ...FORMATS, ...WRITES]);
// The crates whose own macro a use item may import under its own name.
const OWN_CRATES = new Set(["std", "core", "alloc"]);

const trusted = (item: Token | undefined): boolean =>
	item?.kind === "ident" && TRUSTED.has(item.text);

// The path a use item (its use at `start`) imports at the name token `at`: the segments before the
// name, through the groups around it, with a leading :: dropped; null where a token there is no
// path's, such as $crate's $.
function usePath(tree: Tree, start: number, at: number): string[] | null {
	const separator = (end: number): boolean =>
		isPunct(tree.tokens[end], ":") && isPunct(tree.tokens[end - 1], ":");
	const segments = [tree.tokens[at]?.text ?? ""];
	let before = at - 1;
	while (before > start) {
		if (separator(before)) {
			const segment = tree.tokens[before - 2];
			if (segment?.kind === "ident" && before - 2 > start) {
				segments.unshift(segment.text);
				before -= 3;
			} else before -= 2;
			continue;
		}
		// The start of a tree in a group: the group's own path comes before its {.
		const item = tree.tokens[before];
		const open = isOpen(item, "{") ? before : isPunct(item, ",") ? (tree.parent[before] ?? -1) : -1;
		if (open <= start || !isOpen(tree.tokens[open], "{")) return null;
		before = open - 1;
		if (before > start && !separator(before)) return null;
	}
	return segments;
}

// Whether the item from token `from` on, past its other outer attributes and a visibility, is an
// extern crate.
function externCrate(tree: Tree, from: number): boolean {
	let at = from;
	let next = attributeAt(tree, at);
	while (next !== null && !next.inner) {
		at = next.close + 1;
		next = attributeAt(tree, at);
	}
	if (isKeyword(tree.tokens[at], "pub")) {
		at += 1;
		if (isOpen(tree.tokens[at], "(")) at = closeOf(tree, at) + 1;
	}
	return isKeyword(tree.tokens[at], "extern") && isKeyword(tree.tokens[at + 1], "crate");
}

// A macro_rules! or macro definition, at any depth, under a name this reader trusts, and a use item
// that binds such a name to anything but std's, core's or alloc's own macro of that name, by an
// alias or by a path from elsewhere, mark the file "shadowed-macro": rustc reads what that macro
// gives, which this reader doesn't see. So do the definitions whose name it can't read: one whose
// name isn't an identifier, a metavariable among them, defines whatever name its caller gives, and
// one in a macro call's arguments or a macro's definition is made where that macro expands. And so
// does #[macro_use] on an extern crate, which brings that crate's macros in ahead of rustc's own,
// or in a macro call's arguments or a macro's definition, where a macro may put it on one.
function shadows(tree: Tree, unsupported: UnsupportedForm[]): void {
	const end = (at: number): boolean => isPunct(tree.tokens[at], ";");
	const own = (path: readonly string[] | null): boolean =>
		path !== null && OWN_CRATES.has(path[0] ?? "");
	const bodies = macroBodies(tree);
	const made = (at: number): boolean => inCall(tree, at) || within(bodies, at);
	tree.tokens.forEach((item, at) => {
		const rules = isName(item, "macro_rules") && isPunct(tree.tokens[at + 1], "!");
		const defined = isKeyword(item, "macro") ? at + 1 : -1;
		if (rules && trusted(tree.tokens[at + 2])) unsupported.push("shadowed-macro");
		if (trusted(tree.tokens[defined])) unsupported.push("shadowed-macro");
		const named = rules ? at + 2 : defined;
		const unread = named >= 0 && (tree.tokens[named]?.kind !== "ident" || made(at));
		if (unread && !trusted(tree.tokens[named])) unsupported.push("shadowed-macro");
		const attribute = attributeAt(tree, at);
		let imports = false;
		if (attribute !== null && !attribute.inner) {
			applied(tree, attribute, (name) => {
				imports ||= isName(tree.tokens[name], "macro_use");
			});
		}
		if (imports && (made(at) || externCrate(tree, (attribute?.close ?? at) + 1))) {
			unsupported.push("shadowed-macro");
		}
		// A bound's use<'a> lists its captures: no use item.
		if (!isKeyword(item, "use") || isPunct(tree.tokens[at + 1], "<")) return;
		const stop = seek(tree, at + 1, tree.tokens.length, end);
		for (let name = at + 1; name < stop; name++) {
			const bound = tree.tokens[name];
			if (!trusted(bound)) continue;
			const next = tree.tokens[name + 1];
			if (isKeyword(tree.tokens[name - 1], "as")) {
				const imported = tree.tokens[name - 2];
				const same = imported?.text === bound?.text && own(usePath(tree, at, name - 2));
				if (!same) unsupported.push("shadowed-macro");
			} else if (name + 1 === stop || isPunct(next, ",") || next?.kind === "close") {
				if (!own(usePath(tree, at, name))) unsupported.push("shadowed-macro");
			}
		}
	});
}

// --- Doc tests ---

// rustdoc compiles a doc test from a code block of a doc text: a fenced one (``` or ~~~, whatever its
// info string) or one indented four columns, in any Markdown container. These checks don't read its
// code: a doc text that may hold one refuses the source.

// A line that may open or close a fence, wherever its marks sit: these checks don't pair fences as
// rustdoc's Markdown reader does. A run of backticks with a backtick after it on its line is no
// fence, as a backtick fence's info string holds none.
const FENCE_LIKE = /~{3}|`{3,}(?![^`]*`)/;

// What a Markdown line holds past its containers: block quote markers, list item markers with the
// blank after them, a task list item's [ ], [x] or [X], and a footnote definition's [^label]:; the
// line itself first.
const CONTAINER =
	/^[ \t]{0,3}(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])|\[[ xX]\]|\[\^(?:\\.|[^\\\]])*\]:)/;
function contents(line: string): string[] {
	const found = [line];
	let text = line;
	for (let depth = 0; depth < 16; depth++) {
		const marker = CONTAINER.exec(text);
		if (marker === null) break;
		const after = text.slice(marker[0].length);
		// The marker takes one column of a tab after it, which may leave up to three.
		if (after.startsWith("\t")) text = after.replace("\t", "   ");
		else text = after.startsWith(" ") ? after.slice(1) : after;
		found.push(text);
	}
	return found;
}

function columns(line: string): number {
	let width = 0;
	for (const char of line) {
		if (char === " ") width += 1;
		else if (char === "\t") width += 4 - (width % 4);
		else break;
	}
	return width;
}

// Whether a part of a Markdown line is indented four columns or more and holds more than Markdown's
// blanks (spaces and tabs).
const codePart = (part: string): boolean => /[^ \t]/.test(part) && columns(part) >= 4;

// A line indented so, as written or past a container's marker: a line of an indented code block,
// unless a paragraph goes on with it.
const indentedLine = (line: string): boolean => contents(line).some(codePart);

// A doc text's lines, split where Markdown's are: at LF, CR and CR LF.
const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/);

// Whether a doc text may hold a doc test: a fence-like line or an indented code line. rustdoc joins
// doc texts line by line and only takes blanks off a line's start, so a doc test always starts at
// such a line of one of them.
const holdsDocTest = (text: string): boolean =>
	linesOf(text).some((line) => FENCE_LIKE.test(line) || indentedLine(line));

// A line of paragraph text, which an indented line after it goes on with: past at most three blanks,
// it starts with a letter, a digit, a quote or an opening bracket, and opens no ordered list item.
const PARAGRAPH = /^ {0,3}(?!\d{1,9}[.)](?:[ \t]|$))[\p{L}\p{N}"'({]/u;

// Whether a text a macro may make doc text of opens a doc test in itself: a fence-like line; a line
// indented past a container's marker, as a block quote or a list item interrupts a paragraph and may
// start a text; or an indented line after a blank line or a line that is no paragraph text.
function opensDocTest(text: string): boolean {
	const lines = linesOf(text);
	return lines.some((line, at) => {
		if (FENCE_LIKE.test(line)) return true;
		if (contents(line).slice(1).some(codePart)) return true;
		const before = lines[at - 1];
		return (
			before !== undefined && indentedLine(line) && !indentedLine(before) && !PARAGRAPH.test(before)
		);
	});
}

// Whether token `at` sits, at any depth, in a macro call's arguments: a call of any name, or of one
// of `names` where they are given.
function inCall(tree: Tree, at: number, names?: ReadonlySet<string>): boolean {
	for (let group = tree.parent[at] ?? -1; group >= 0; group = tree.parent[group] ?? -1) {
		const name = tree.tokens[group - 2];
		const call = isPunct(tree.tokens[group - 1], "!") && name?.kind === "ident";
		if (call && (names === undefined || names.has(name.text))) return true;
	}
	return false;
}

const ENV_VALUES = new Set(["env", "option_env"]);

// Whether each piece of the concat! whose group opens at `open` has a text these checks know, or is
// an env! or option_env! value: a literal, a negative number, or a concat! of such pieces. Any other
// piece (stringify!, another macro, a constant, a metavariable) may make any text.
function knownPieces(tree: Tree, open: number, depth: number): boolean {
	const end = closeOf(tree, open);
	const comma = (at: number): boolean => isPunct(tree.tokens[at], ",");
	for (let at = open + 1; at < end; ) {
		const to = seek(tree, at, end, comma);
		const item = tree.tokens[at];
		const whole = (group: number): boolean => group >= 0 && closeOf(tree, group) + 1 === to;
		const nested = macroGroup(tree, at, CONCAT);
		const known =
			to === at ||
			(to === at + 1 && literal(item)) ||
			(to === at + 2 && isPunct(item, "-") && tree.tokens[at + 1]?.kind === "number") ||
			whole(macroGroup(tree, at, ENV_VALUES)) ||
			(whole(nested) && depth < 16 && knownPieces(tree, nested, depth + 1));
		if (!known) return false;
		at = to + 1;
	}
	return true;
}

// The doc texts of a source, each read alone: its doc comments, a block comment's with its stars kept
// too, where rustc may keep them; each doc = value that is a literal or a concat! of literals, in an
// attribute or anywhere else, a macro call's arguments among them, which the macro may make an
// attribute of; and each string or concat! in a macro call's arguments or a macro's definition, which
// a macro may make doc text of, a concat! with a piece whose text isn't known among them. A text that
// may hold a doc test marks the file "doc-test", and so do three ~ tokens in a row, which stringify!
// prints as a fence. A doc = value of another kind marks it "doc-value" in an attribute, a macro
// call's arguments or a macro's definition.
function docForms(
	tree: Tree,
	bodies: readonly (readonly [number, number])[],
	unsupported: UnsupportedForm[],
): void {
	let test = tree.docs.some(
		({ text, raw }) => holdsDocTest(text) || (raw !== undefined && holdsDocTest(raw)),
	);
	const tildes = (at: number): boolean =>
		[0, 1, 2].every((step) => isPunct(tree.tokens[at + step], "~"));
	test ||= tree.tokens.some((_, at) => tildes(at));
	const attributes = new Set<number>();
	tree.tokens.forEach((_, at) => {
		const attribute = attributeAt(tree, at);
		for (let token = at; attribute !== null && token <= attribute.close; token++) {
			attributes.add(token);
		}
	});
	// doc and the = before its value, which == and => are not.
	const assigned = (at: number): boolean =>
		isName(tree.tokens[at], "doc") &&
		isPunct(tree.tokens[at + 1], "=") &&
		!isPunct(tree.tokens[at + 2], "=") &&
		!isPunct(tree.tokens[at + 2], ">");
	tree.tokens.forEach((item, at) => {
		const called = inCall(tree, at);
		if (assigned(at)) {
			const value = valueAfter(tree, at + 1);
			if (value !== null) test ||= holdsDocTest(value);
			else if (attributes.has(at) || called || within(bodies, at)) unsupported.push("doc-value");
		}
		const made = called || within(bodies, at);
		// The fence test runs on the text a concat! makes, never on each of its literals.
		if (!made || inCall(tree, at, CONCAT)) return;
		const group = macroGroup(tree, at, CONCAT);
		if (group >= 0) {
			test ||= !knownPieces(tree, group, 0) || opensDocTest(concatText(tree, group, 0).text);
		} else if (item.kind === "string") test ||= opensDocTest(item.text);
	});
	if (test) unsupported.push("doc-test");
}

// The arms of the macro definitions `bodies` holds, each by its matcher's and its transcriber's open
// tokens: each matcher => transcriber of a macro_rules! group or a macro item's, and a macro item's
// argument group with its body.
function macroArms(
	tree: Tree,
	bodies: readonly (readonly [number, number])[],
): { readonly matcher: number; readonly transcriber: number }[] {
	const arms: { readonly matcher: number; readonly transcriber: number }[] = [];
	for (const [open, close] of bodies) {
		if (closeOf(tree, open) !== close) {
			arms.push({ matcher: open, transcriber: closeOf(tree, open) + 1 });
			continue;
		}
		for (let at = open + 1; at < close; ) {
			const arrow = closeOf(tree, at) + 1;
			const arm =
				tree.tokens[at]?.kind === "open" &&
				isPunct(tree.tokens[arrow], "=") &&
				isPunct(tree.tokens[arrow + 1], ">") &&
				tree.tokens[arrow + 2]?.kind === "open";
			if (arm) {
				arms.push({ matcher: at, transcriber: arrow + 2 });
				at = closeOf(tree, arrow + 2) + 1;
			} else at += 1;
		}
	}
	return arms;
}

// In a macro's definition, an attribute the macro builds where these checks can't read it: one whose
// path is a metavariable, at the top or inside cfg_attr or unsafe(…), marks the file
// "macro-definition", and a doc path that = and a literal or a concat! of literals don't follow marks
// it "doc-value". A lone metavariable that its arm's matcher captures as #[$name:meta] is left alone:
// the macro's call writes that attribute, and these checks read it there.
function builtAttributes(
	tree: Tree,
	bodies: readonly (readonly [number, number])[],
	unsupported: UnsupportedForm[],
): void {
	const captures: { readonly name: string; readonly at: number }[] = [];
	const built: Attribute[] = [];
	tree.tokens.forEach((_, at) => {
		const attribute = attributeAt(tree, at);
		if (attribute === null || !within(bodies, at)) return;
		const [dollar, name, colon, fragment] = tree.tokens.slice(attribute.open + 1, attribute.close);
		const capture =
			attribute.close === attribute.open + 5 &&
			isPunct(dollar, "$") &&
			isPunct(colon, ":") &&
			isName(fragment, "meta");
		if (capture && name?.kind === "ident") captures.push({ name: name.text, at });
		else built.push(attribute);
	});
	const arms = macroArms(tree, bodies);
	const holds = (open: number, at: number): boolean => open < at && at < closeOf(tree, open);
	// Whether the matcher of the innermost arm whose transcriber holds token `at` captures `name` as
	// #[$name:meta].
	const captured = (name: string, at: number): boolean => {
		const arm = arms
			.filter(({ transcriber }) => holds(transcriber, at))
			.reduce<(typeof arms)[number] | null>(
				(inner, each) => (inner === null || each.transcriber > inner.transcriber ? each : inner),
				null,
			);
		if (arm === null) return false;
		return captures.some((capture) => capture.name === name && holds(arm.matcher, capture.at));
	};
	for (const attribute of built) {
		applied(tree, attribute, (item) => {
			const at = item === attribute.open ? item + 1 : item;
			if (isPunct(tree.tokens[at], "$")) {
				const name = tree.tokens[at + 1];
				const end = at + 2;
				const alone =
					end === closeOf(tree, tree.parent[at] ?? -1) || isPunct(tree.tokens[end], ",");
				if (!(alone && name?.kind === "ident" && captured(name.text, at))) {
					unsupported.push("macro-definition");
				}
			} else if (isName(tree.tokens[at], "doc") && !isPunct(tree.tokens[at + 1], "=")) {
				unsupported.push("doc-value");
			}
		});
	}
}

// Why a source is refused as a whole: a form this reading can't follow.
export type UnsupportedForm =
	| "doc-test"
	| "doc-value"
	| "include-argument"
	| "lexical-form"
	| "macro-definition"
	| "nested-module"
	| "path-attribute"
	| "renamed-macro"
	| "shadowed-macro"
	| "unknown-token";

export interface RustReading {
	// Every string literal's value, escapes decoded, and the text each concat! of literal pieces
	// makes.
	readonly strings: readonly string[];
	// Every identifier's name, each once, macro arguments and definitions among them.
	readonly names: ReadonlySet<string>;
	// Every name and string in a cfg position, in order.
	readonly cfgNames: readonly string[];
	// The cfg positions whose cfg is chosen where this reader can't see it.
	readonly cfgUnknown: number;
	// Every mod declaration, inline or not, with the #[path] values on it and the inline modules
	// around it.
	readonly mods: readonly ModDecl[];
	// The paths include!, include_str! and include_bytes! read.
	readonly includes: readonly RustInclude[];
	// A mark for each form the source holds that names a file in a way this reading can't follow.
	readonly unsupported: readonly UnsupportedForm[];
}

// The one reading of a Rust source that the tree rules and the reference check take: the text is
// parsed once.
export function readRust(text: string): RustReading {
	const tree = parse(text);
	const bodies = macroBodies(tree);
	const cfg = cfgReading(tree, bodies);
	const unsupported: UnsupportedForm[] = [];
	// rustc reads past such a character as it sees fit (a blank, a lookalike's token), so what is
	// written around it can't be read here.
	if (tree.tokens.some(({ kind }) => kind === "unknown")) unsupported.push("unknown-token");
	// rustc 1.95.0 reads these otherwise than this reader, or by the crate's edition, which it
	// doesn't know: a #! first line that isn't an inner attribute, a frontmatter fence, a C string,
	// and a token it reads past otherwise (Token.misread).
	if (shebangLine(text)) unsupported.push("lexical-form");
	if (frontmatter(text)) unsupported.push("lexical-form");
	if (tree.tokens.some(({ cString }) => cString === true)) unsupported.push("lexical-form");
	if (tree.tokens.some(({ misread }) => misread === true)) unsupported.push("lexical-form");
	// A debugger visualizer names a file rustc reads, by a path these checks don't follow. The word
	// marks the file wherever it is: a macro may build the attribute from it in its arguments or its
	// definition.
	if (tree.tokens.some((item) => isName(item, "debugger_visualizer"))) {
		unsupported.push("path-attribute");
	}
	const mods = modules(tree, bodies, unsupported);
	const found = {
		strings: strings(tree),
		names: new Set(tree.tokens.flatMap(({ kind, text }) => (kind === "ident" ? [text] : []))),
		cfgNames: cfg.names,
		includes: includes(tree, bodies, unsupported),
	};
	renames(tree, unsupported);
	shadows(tree, unsupported);
	builtAttributes(tree, bodies, unsupported);
	docForms(tree, bodies, unsupported);
	return { ...found, cfgUnknown: cfg.unknown, mods, unsupported };
}

// --- TOML, for Cargo's files ---

export type Toml = string | number | boolean | Toml[] | TomlTable;
export interface TomlTable {
	[key: string]: Toml;
}

class Unparsable extends Error {}

const tableOf = (): TomlTable => Object.create(null) as TomlTable;
export const isTable = (value: Toml | undefined): value is TomlTable =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// A table's own table at `key`, or null.
export function tableAt(table: TomlTable | null, key: string): TomlTable | null {
	const value = table?.[key];
	return isTable(value) ? value : null;
}

const BARE_KEY = /[A-Za-z0-9_-]+/y;
const DATE_TIME =
	/\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?/y;
const NUMBER =
	/[+-]?(?:inf|nan)|0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/y;
const TOML_ESCAPES: Readonly<Record<string, string>> = {
	b: "\b",
	t: "\t",
	n: "\n",
	f: "\f",
	r: "\r",
	e: "\u001b",
	'"': '"',
	"\\": "\\",
};

// TOML as Cargo reads it: every value kind, dotted and quoted keys, tables and arrays of tables,
// and inline tables and arrays across lines with a trailing comma. Dates read as their text. null
// where it doesn't parse, so nothing it names goes unchecked.
export function parseToml(source: string): TomlTable | null {
	const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
	let at = 0;
	const fail = (): never => {
		throw new Unparsable();
	};
	const space = (): void => {
		while (text[at] === " " || text[at] === "\t") at++;
	};
	const comment = (): void => {
		if (text[at] === "#") while (at < text.length && text[at] !== "\n") at++;
	};
	const newline = (): boolean => {
		if (text[at] === "\n") at++;
		else if (text[at] === "\r" && text[at + 1] === "\n") at += 2;
		else return false;
		return true;
	};
	const blank = (): void => {
		for (;;) {
			space();
			comment();
			if (!newline()) return;
		}
	};
	const endOfLine = (): void => {
		space();
		comment();
		if (at < text.length && !newline()) fail();
	};
	const hex = (length: number): string => {
		const digits = text.slice(at, at + length);
		if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(digits)) fail();
		at += length;
		const point = Number.parseInt(digits, 16);
		return point <= 0x10ffff ? String.fromCodePoint(point) : fail();
	};
	const escapeAt = (): string => {
		const c = text[at + 1] ?? "";
		at += 2;
		if (c === "u") return hex(4);
		if (c === "U") return hex(8);
		if (c === "x") return hex(2);
		return TOML_ESCAPES[c] ?? fail();
	};
	const basic = (): string => {
		let value = "";
		at++;
		for (;;) {
			const c = text[at];
			if (c === undefined || c === "\n" || c === "\r") fail();
			if (c === '"') break;
			if (c === "\\") value += escapeAt();
			else {
				value += c;
				at++;
			}
		}
		at++;
		return value;
	};
	const literal = (): string => {
		const end = text.indexOf("'", at + 1);
		const value = end < 0 ? fail() : text.slice(at + 1, end);
		if (/[\r\n]/.test(value)) fail();
		at = end + 1;
		return value;
	};
	// """…""" or '''…''', which may end with up to two more quotes.
	const multiline = (quote: string): string => {
		at += 3;
		newline();
		let value = "";
		for (;;) {
			if (at >= text.length) fail();
			if (text.startsWith(quote.repeat(3), at)) {
				let extra = 0;
				while (extra < 2 && text[at + 3 + extra] === quote) extra++;
				value += quote.repeat(extra);
				at += 3 + extra;
				return value;
			}
			const c = text[at] ?? "";
			if (quote === '"' && c === "\\") {
				let after = at + 1;
				while (text[after] === " " || text[after] === "\t") after++;
				if (text[after] === "\n" || (text[after] === "\r" && text[after + 1] === "\n")) {
					at = after;
					while (/[ \t\r\n]/.test(text[at] ?? "")) at++;
				} else value += escapeAt();
			} else {
				value += c;
				at++;
			}
		}
	};
	const simpleKey = (): string => {
		if (text[at] === '"') return basic();
		if (text[at] === "'") return literal();
		BARE_KEY.lastIndex = at;
		const bare = BARE_KEY.exec(text)?.[0] ?? fail();
		at += bare.length;
		return bare;
	};
	const key = (): string[] => {
		const keys = [simpleKey()];
		for (;;) {
			space();
			if (text[at] !== ".") return keys;
			at++;
			space();
			keys.push(simpleKey());
		}
	};
	const ended = (): void => {
		if (!/^(?:[ \t\r\n,\]}#]|$)/.test(text.slice(at, at + 1))) fail();
	};
	const value = (depth: number): Toml => {
		if (depth > 128) fail();
		const c = text[at];
		if (c === '"') return text.startsWith('"""', at) ? multiline('"') : basic();
		if (c === "'") return text.startsWith("'''", at) ? multiline("'") : literal();
		if (c === "[") {
			at++;
			const items: Toml[] = [];
			blank();
			while (text[at] !== "]") {
				items.push(value(depth + 1));
				blank();
				if (text[at] === ",") {
					at++;
					blank();
				} else if (text[at] !== "]") fail();
			}
			at++;
			return items;
		}
		if (c === "{") {
			at++;
			const inline = tableOf();
			blank();
			while (text[at] !== "}") {
				const keys = key();
				space();
				if (text[at] !== "=") fail();
				at++;
				space();
				assign(inline, keys, value(depth + 1));
				blank();
				if (text[at] === ",") {
					at++;
					blank();
				} else if (text[at] !== "}") fail();
			}
			at++;
			return inline;
		}
		for (const word of ["true", "false"]) {
			if (text.startsWith(word, at)) {
				at += word.length;
				ended();
				return word === "true";
			}
		}
		for (const pattern of [DATE_TIME, NUMBER]) {
			pattern.lastIndex = at;
			const match = pattern.exec(text)?.[0];
			if (match === undefined || match === "") continue;
			at += match.length;
			ended();
			if (pattern === DATE_TIME) return match;
			const number = match.replace(/^\+/, "").replaceAll("_", "");
			if (number.endsWith("inf")) return number.startsWith("-") ? -Infinity : Infinity;
			return number.endsWith("nan") ? Number.NaN : Number(number);
		}
		return fail();
	};
	// Each key but the last names a table, made where missing; an array of tables gives its last.
	const descend = (table: TomlTable, name: string): TomlTable => {
		const found = table[name];
		if (found === undefined) {
			const made = tableOf();
			table[name] = made;
			return made;
		}
		if (Array.isArray(found)) {
			const last = found.at(-1);
			return isTable(last) ? last : fail();
		}
		return isTable(found) ? found : fail();
	};
	const assign = (table: TomlTable, keys: readonly string[], item: Toml): void => {
		let target = table;
		for (const name of keys.slice(0, -1)) target = descend(target, name);
		const last = keys.at(-1) ?? fail();
		if (last in target) fail();
		target[last] = item;
	};
	try {
		const root = tableOf();
		let current = root;
		for (;;) {
			blank();
			if (at >= text.length) return root;
			if (text[at] === "[") {
				const array = text[at + 1] === "[";
				at += array ? 2 : 1;
				space();
				const keys = key();
				space();
				if (!text.startsWith(array ? "]]" : "]", at)) fail();
				at += array ? 2 : 1;
				endOfLine();
				let parent = root;
				for (const name of keys.slice(0, -1)) parent = descend(parent, name);
				const last = keys.at(-1) ?? fail();
				if (array) {
					const list = parent[last] ?? [];
					if (!Array.isArray(list)) fail();
					const made = tableOf();
					(list as Toml[]).push(made);
					parent[last] = list;
					current = made;
				} else current = descend(parent, last);
			} else {
				const keys = key();
				space();
				if (text[at] !== "=") fail();
				at++;
				space();
				assign(current, keys, value(0));
				endOfLine();
			}
		}
	} catch (error) {
		if (error instanceof Unparsable) return null;
		throw error;
	}
}
