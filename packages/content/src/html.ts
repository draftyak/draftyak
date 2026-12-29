import { type Options, selectAll } from "css-select";
import { type CssNode, generate, ident, parse, string, tokenize, tokenTypes, walk } from "css-tree";
import {
	type AnyNode,
	type ChildNode,
	Document,
	Element,
	isTag,
	isText,
	type ParentNode,
	Text,
} from "domhandler";
import {
	type DefaultTreeAdapterMap,
	type DefaultTreeAdapterTypes,
	defaultTreeAdapter,
	parse as parseHtml,
	type TreeAdapter,
} from "parse5";
import {
	type Backdrop,
	type BackgroundScope,
	backdropOver,
	either,
	longhands,
	type Reach,
} from "./css-background.ts";
import {
	asciiLower,
	type Color,
	type ColorScope,
	colorOf,
	colorText,
	componentsOf,
	indistinct,
	type Measure,
	NAMED,
	readColor,
	remembered,
	rewritten,
	stripped,
	systemColor,
	type Triple,
} from "./css-color.ts";
import { lexer, matches, oneEngine } from "./css-grammar.ts";
import {
	finishHygiene,
	type HygieneOptions,
	type HygieneResult,
	hygieneLimits,
	instructionLike,
	placeholder,
	type ReadMessage,
	sourceText,
} from "./hygiene.ts";
import { boundedText, ContentError } from "./limits.ts";
import { type LinkTarget, linkTarget } from "./links.ts";

const NONCONTENT = new Set(
	"script style head title template iframe frame frameset object embed applet svg math noscript canvas audio video source track link meta base input select textarea button option".split(
		" ",
	),
);
const BLOCKS = new Set(
	"address article aside blockquote br dd div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody td th thead tr ul".split(
		" ",
	),
);
const BLOCK_LEVEL = new Set([
	...BLOCKS,
	..."html body caption center details dialog dir form hgroup legend listing menu plaintext search summary tfoot xmp".split(
		" ",
	),
]);
// A part of a table outside of one gets an anonymous table around it, which is
// inline in an inline box.
const ATOMIC = new Set("col colgroup marquee tbody td tfoot th thead tr".split(" "));
// How an element's own box takes part: an atomic one is inline outside and a
// block inside, a caption lies beside its table's background, a loose one may lie
// anywhere, and display:contents leaves none.
type Box = "block" | "inline" | "atomic" | "caption" | "loose" | "none";
const PROPERTIES = new Set(
	"display float position visibility content-visibility opacity font font-size width height max-width max-height line-height mso-hide color color-scheme background background-color background-image background-size background-repeat background-position background-clip -webkit-background-size -webkit-background-clip -webkit-text-fill-color transform clip clip-path left right top bottom text-indent".split(
		" ",
	),
);
// A rule that sets nothing else hides no text. It isn't followed, so that it
// takes nothing from the limits for a body.
const PLACING = new Set(["float", "position"]);
// The longhands of a background that decide what lies behind the text, and the
// aliases that both engines give two of them.
const BACKGROUND =
	"background-color background-image background-size background-repeat background-position background-clip".split(
		" ",
	);
const ALIASES = new Map([
	["-webkit-background-size", "background-size"],
	["-webkit-background-clip", "background-clip"],
]);
type Declaration = {
	property: string;
	value: string;
	important: boolean;
	specificity: number;
	order: number;
	layer: readonly number[];
	inline: boolean;
	hint: boolean;
	userAgent?: boolean;
	// Uncertain matches or parse readings this declaration needs; it applies
	// only in the readings where every one of them holds.
	uncertain: readonly number[];
};
// A declaration that wins the cascade, with its value after substitution, or
// without one where the engines then find it invalid.
type Winner = Declaration & { text: string | undefined };
type Colors = {
	// Whether the element uses a dark color scheme.
	dark: boolean;
	// The computed color, and the fill that replaces it in the text.
	current: Color;
	fill: { value: string; dark: boolean } | undefined;
	// What lies behind the text, and behind the blocks inside. An inline box
	// paints its background beside such blocks, not behind them.
	backdrop: Backdrop;
	around: Backdrop;
	// The share of each pixel that the groups around the text keep, and the shade
	// that they add to it, where the pixels behind them are known.
	share: number;
	shade: Triple | undefined;
};
type StyleBranch = {
	conditions: string[];
	values: Map<Element, Declaration[]>;
	layers: { path: readonly number[]; order: number }[];
};
// Undefined is the guaranteed-invalid initial value; null is outside the
// bounded model and must not incorrectly select a known fallback.
type VariableValue = string | undefined | null;
type Variables = { own: Map<string, VariableValue>; parent?: Variables };
// What a reading of the mail assumes wherever browsers can differ: whether one
// knows a group of environment variables, and which engine reads an attribute.
type Answers = ReadonlyMap<string, boolean>;
type Scope = {
	attributes: Readonly<Record<string, string>>;
	root: boolean;
	name: string;
	// Whether a rule that isn't followed, or that may not match, can change boxes.
	unsure: boolean;
	// Whether the page itself asks for a dark color scheme.
	darkPage: boolean;
	// The longhands of a background shorthand, split once for each body.
	split: (background: string) => ReadonlyMap<string, string>;
	ask: (question: string) => boolean;
	// The attributes whose value or fallback is being resolved, and those whose
	// value turned out to need itself.
	active: string[];
	falling: string[];
	cyclic: Set<string>;
};
type Source = Scope & { lookup: (name: string) => VariableValue };
type Appearance = {
	hidden: boolean;
	visibilityHidden: boolean;
	fontZero: boolean;
	// A lower bound on the font size in pixels, or zero where the size is uncertain.
	fontLeast: number;
	colors: Colors;
	// The element's own values of the properties that only "inherit" hands down.
	own: ReadonlyMap<string, string>;
	box: Box;
	// Whether the boxes inside are items of a flex box or a grid, or parts of a table.
	inside: "flow" | "items" | "table";
	// What lies behind the element's own background.
	beneath: Backdrop;
	variables: Variables;
	answers: Answers;
};
// The share of its own colour below which text cannot be read on any background.
const FAINT = 0.05;
const BACKGROUND_ATTRIBUTE = /^(?:body|table|thead|tbody|tfoot|tr|td|th)$/;
const MAX_RENDER_WORK = 2_400_000;
const MAX_MATCH_WORK = 2_000_000;
const MAX_NESTING = 32;
// The parser's own recursion takes this depth with a stack of 1 MB.
const MAX_PARSER_NESTING = 256;
const MAX_UNCERTAIN = 8;
const MAX_READINGS = 64;
const NONRENDERED_TEXT =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Match the final hygiene pass's removed controls.
	/[\p{Default_Ignorable_Code_Point}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

function boundedDom(input: string): {
	root: Document;
	elements: Element[];
	inertTextUnits: number;
} {
	type Node = DefaultTreeAdapterTypes.Node;
	type Parent = DefaultTreeAdapterTypes.ParentNode;
	type Child = DefaultTreeAdapterTypes.ChildNode;
	let nodes = 0;
	let work = 0;
	const templateParents = new WeakMap<Node, Node>();
	function count(): void {
		if (++nodes > 20_000) throw new ContentError("STRUCTURE_LIMIT");
	}
	function spend(): void {
		if (++work > 2_000_000) throw new ContentError("STRUCTURE_LIMIT");
	}
	function children(node: Node): readonly Child[] {
		return "childNodes" in node ? node.childNodes : [];
	}
	function checkPlacement(parent: Parent, child: Node): void {
		let depth = 0;
		let ancestor: Node | null = parent;
		while (ancestor && ancestor.nodeName !== "#document") {
			spend();
			if (++depth > 128) throw new ContentError("STRUCTURE_LIMIT");
			ancestor =
				templateParents.get(ancestor) ?? ("parentNode" in ancestor ? ancestor.parentNode : null);
		}
		// Formatting reconstruction and the adoption-agency algorithm can move
		// existing subtrees. Check their new depth before each tree mutation.
		const pending = [{ node: child, depth: depth + 1 }];
		while (pending.length) {
			const entry = pending.pop();
			if (!entry) break;
			spend();
			if (entry.depth > 128) throw new ContentError("STRUCTURE_LIMIT");
			for (const node of children(entry.node)) pending.push({ node, depth: entry.depth + 1 });
			if (defaultTreeAdapter.isElementNode(entry.node) && entry.node.tagName === "template") {
				const content = (entry.node as DefaultTreeAdapterTypes.Template).content;
				if (content) pending.push({ node: content, depth: entry.depth + 1 });
			}
		}
	}
	const adapter: TreeAdapter<DefaultTreeAdapterMap> = {
		...defaultTreeAdapter,
		createElement(name, namespace, attributes) {
			count();
			if (attributes.length > 128) throw new ContentError("STRUCTURE_LIMIT");
			return defaultTreeAdapter.createElement(name, namespace, attributes);
		},
		createCommentNode(data) {
			count();
			return defaultTreeAdapter.createCommentNode(data);
		},
		createTextNode(value) {
			count();
			return defaultTreeAdapter.createTextNode(value);
		},
		createDocumentFragment() {
			count();
			return defaultTreeAdapter.createDocumentFragment();
		},
		appendChild(parent, child) {
			checkPlacement(parent, child);
			defaultTreeAdapter.appendChild(parent, child);
		},
		insertBefore(parent, child, reference) {
			checkPlacement(parent, child);
			defaultTreeAdapter.insertBefore(parent, child, reference);
		},
		insertText(parent, text) {
			const previous = parent.childNodes.at(-1);
			if (previous && defaultTreeAdapter.isTextNode(previous)) previous.value += text;
			else adapter.appendChild(parent, adapter.createTextNode(text));
		},
		insertTextBefore(parent, text, reference) {
			const previous = parent.childNodes[parent.childNodes.indexOf(reference) - 1];
			if (previous && defaultTreeAdapter.isTextNode(previous)) previous.value += text;
			else adapter.insertBefore(parent, adapter.createTextNode(text), reference);
		},
		adoptAttributes(element, attributes) {
			// Late html/body tokens add attributes to their original elements.
			const names = new Set(element.attrs.map((attribute) => attribute.name));
			for (const attribute of attributes) {
				names.add(attribute.name);
				if (names.size > 128) throw new ContentError("STRUCTURE_LIMIT");
			}
			defaultTreeAdapter.adoptAttributes(element, attributes);
		},
		setTemplateContent(template, content) {
			templateParents.set(content, template);
			checkPlacement(template, content);
			defaultTreeAdapter.setTemplateContent(template, content);
		},
		setDocumentType(document, name, publicId, systemId) {
			if (!document.childNodes.some((node) => defaultTreeAdapter.isDocumentTypeNode(node))) count();
			defaultTreeAdapter.setDocumentType(document, name, publicId, systemId);
		},
	};
	const parsed = parseHtml(input, { treeAdapter: adapter });
	const root = new Document([]);
	const elements: Element[] = [];
	let converted = 0;
	let inertTextUnits = 0;
	function measureInert(source: Node, depth: number): void {
		if (++converted > 20_000 || depth > 128) throw new ContentError("STRUCTURE_LIMIT");
		if (defaultTreeAdapter.isTextNode(source)) inertTextUnits += source.value.length;
		for (const child of children(source)) measureInert(child, depth + 1);
		if (defaultTreeAdapter.isElementNode(source) && source.tagName === "template") {
			const content = (source as DefaultTreeAdapterTypes.Template).content;
			if (content) measureInert(content, depth + 1);
		}
	}
	function convert(source: Node, parent: ParentNode, depth: number): void {
		if (++converted > 20_000 || depth > 128) throw new ContentError("STRUCTURE_LIMIT");
		let node: ChildNode;
		if (defaultTreeAdapter.isTextNode(source)) node = new Text(source.value);
		else if (defaultTreeAdapter.isElementNode(source)) {
			if (source.attrs.length > 128) throw new ContentError("STRUCTURE_LIMIT");
			const element = new Element(
				source.tagName,
				Object.fromEntries(source.attrs.map((a) => [a.name, a.value])),
			);
			elements.push(element);
			node = element;
			for (const child of source.childNodes) convert(child, element, depth + 1);
			// A template's fragment is not part of the rendered document or its
			// selector tree. Account for withheld text without activating its CSS.
			if (source.tagName === "template") {
				const content = (source as DefaultTreeAdapterTypes.Template).content;
				if (content) measureInert(content, depth + 1);
			}
		} else return;
		node.parent = parent;
		node.prev = parent.children.at(-1) ?? null;
		if (node.prev) node.prev.next = node;
		parent.children.push(node);
	}
	for (const child of parsed.childNodes) convert(child, root, 1);
	return { root, elements, inertTextUnits };
}

// The text without comments and strings. A quote that nothing closes opens no
// string, and every later one of its kind is an escape.
function structure(source: string): string {
	return source.replace(
		/\/\*[\s\S]*?(?:\*\/|$)|(["'])(?:\\[\s\S]|(?!\1)[^\\])*(\1|\\?$)/g,
		(text: string, quote?: string, end?: string) =>
			quote && end !== quote ? structure(text.slice(1).replaceAll(`\\${quote}`, " ")) : "",
	);
}

function cssAst(source: string, context: "stylesheet" | "declarationList"): CssNode | undefined {
	// Bound nesting before invoking a parser whose grammar includes recursive structures.
	const structural = structure(source);
	let depth = 0;
	for (const char of structural) {
		if ("{([".includes(char) && ++depth > 32) throw new ContentError("STRUCTURE_LIMIT");
		if ("})]".includes(char)) depth = Math.max(0, depth - 1);
	}
	// The parser ends a string at a line break, and may nest what follows.
	boundedNesting(source, () => {}, MAX_PARSER_NESTING);
	try {
		return parse(source, {
			context,
			positions: true,
			// css-tree recovers individual malformed rules/declarations as Raw nodes.
			// Those nodes are ignored below; their siblings remain usable.
			onParseError() {},
		});
	} catch {
		return undefined;
	}
}

const OPENERS = new Map([
	[tokenTypes.Function, ")"],
	[tokenTypes.LeftParenthesis, ")"],
	[tokenTypes.LeftSquareBracket, "]"],
	[tokenTypes.LeftCurlyBracket, "}"],
]);
const CLOSERS = new Map([
	[tokenTypes.RightParenthesis, ")"],
	[tokenTypes.RightSquareBracket, "]"],
	[tokenTypes.RightCurlyBracket, "}"],
]);

function escapedEnd(text: string): boolean {
	let end = text.length;
	while (text[end - 1] === "\\") end--;
	return (text.length - end) % 2 === 1;
}

// A value cut off by the end of a style attribute or element keeps its open
// tokens in the source slice. CSS closes them at the end of input: first the
// last comment, string or URL, then each open function and block, innermost
// first.
function closedValue(value: string): string {
	const open: string[] = [];
	let last: { type: number; raw: string } | undefined;
	tokenize(value, (type, start, end) => {
		last = { type, raw: value.slice(start, end) };
		const closer = OPENERS.get(type);
		if (closer) open.push(closer);
		else if (CLOSERS.has(type) && CLOSERS.get(type) === open.at(-1)) open.pop();
	});
	let output = value;
	if (last?.type === tokenTypes.Comment && !(last.raw.length >= 4 && last.raw.endsWith("*/")))
		output += "*/";
	else if (last?.type === tokenTypes.String) {
		const quote = last.raw[0] ?? "";
		const body = last.raw.slice(1);
		// An escape at the end of input adds nothing to the string.
		if (escapedEnd(body)) output = `${output.slice(0, -1)}${quote}`;
		else if (!body.endsWith(quote) || escapedEnd(body.slice(0, -1))) output += quote;
	} else if (last?.type === tokenTypes.Url || last?.type === tokenTypes.BadUrl) {
		// Outside a string, an escape at the end of input is U+FFFD.
		if (escapedEnd(last.raw)) output += "\uFFFD)";
		else if (!last.raw.endsWith(")") || escapedEnd(last.raw.slice(0, -1))) output += ")";
	} else if (last?.type === tokenTypes.Delim && last.raw === "\\") output += "\uFFFD";
	return output + open.reverse().join("");
}

// A custom property, or a value that uses var(), may hold any tokens except a
// bad string, a bad URL or a closing bracket without its opener.
function wellFormed(value: string): boolean {
	const open: string[] = [];
	for (const { type } of valueTokens(value)) {
		if (type === tokenTypes.BadString || type === tokenTypes.BadUrl) return false;
		const closer = OPENERS.get(type);
		if (closer) open.push(closer);
		else if (CLOSERS.has(type) && CLOSERS.get(type) !== open.pop()) return false;
	}
	return true;
}

const NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/i;
const UNIT_CACHE = new Map<string, boolean>();

// CSS compares a dimension's whole decoded unit with the unit names; the type
// matcher alone would skip whitespace around it.
function knownUnit(unit: string): boolean {
	if (!/^[a-z]+$/i.test(unit)) return false;
	const name = unit.toLowerCase();
	let known = UNIT_CACHE.get(name);
	if (known === undefined) {
		try {
			known = matches(lexer.matchType("attr-unit", name));
		} catch (error) {
			if (error instanceof ContentError) throw error;
			known = false;
		}
		if (UNIT_CACHE.size < 256) UNIT_CACHE.set(name, known);
	}
	return known;
}

// The pinned grammar also accepts IE hacks such as 16px\9 or 1\0, whose
// decoded units are unknown to CSS.
function unknownUnit(value: string): boolean {
	let unknown = false;
	tokenize(value, (type, start, end) => {
		if (type !== tokenTypes.Dimension || unknown) return;
		const raw = value.slice(start, end);
		const number = raw.match(NUMBER)?.[0] ?? "";
		unknown = !knownUnit(ident.decode(raw.slice(number.length)));
	});
	return unknown;
}

function decodedToken(type: number, raw: string): string {
	if (type === tokenTypes.Dimension) {
		// The tokenizer fixes a Dimension's number before its unit, so an escaped
		// digit, exponent or point belongs to the unit. Decode only the unit; an
		// unknown unit keeps its raw text for the grammar check to reject.
		const number = raw.match(NUMBER)?.[0] ?? "";
		const unit = raw.slice(number.length);
		const decoded = ident.decode(unit);
		return number && decoded !== unit && knownUnit(decoded) ? `${number}${decoded}/**/` : raw;
	}
	const decoded = ident.decode(raw);
	let same = false;
	tokenize(decoded, (decodedType, decodedStart, decodedEnd) => {
		same = decodedType === type && decodedStart === 0 && decodedEnd === decoded.length;
	});
	// Escapes cannot turn an identifier into a number/dimension or supply
	// a delimiter. Preserve the original token boundary after decoding too:
	// an escape terminator is not a separate whitespace token.
	return same && decoded !== raw ? `${decoded}/**/` : raw;
}

// Nothing here reads the words of a string or an address, only whether there
// are any, so a picture embedded in a style costs no more than a linked one.
function shortened(type: number, raw: string): string {
	if (type === tokenTypes.String) return raw.length > 2 ? '"x"' : raw;
	return stripped(raw.slice(raw.indexOf("(") + 1, -1)) ? "url(x)" : "url()";
}

function lexicalValue(value: string): string {
	const parts: { type: number; text: string }[] = [];
	tokenize(value, (type, start, end) => {
		const raw = value.slice(start, end);
		parts.push({
			type,
			text:
				type === tokenTypes.Comment
					? "/**/"
					: type === tokenTypes.WhiteSpace
						? " "
						: type === tokenTypes.Ident ||
								type === tokenTypes.Function ||
								type === tokenTypes.Dimension ||
								type === tokenTypes.Hash
							? decodedToken(type, raw)
							: type === tokenTypes.String || type === tokenTypes.Url
								? shortened(type, raw)
								: raw,
		});
	});
	// A declared value excludes leading and trailing whitespace, and comments
	// are not tokens. An empty or comment-only custom property stays empty.
	const blank = (index: number): boolean =>
		parts[index]?.type === tokenTypes.WhiteSpace || parts[index]?.type === tokenTypes.Comment;
	let first = 0;
	let last = parts.length;
	while (first < last && blank(first)) first++;
	while (last > first && blank(last - 1)) last--;
	return parts
		.slice(first, last)
		.map((part) => part.text)
		.join("");
}

const comparisonValue = /* @__PURE__ */ remembered((value) => {
	let output = "";
	tokenize(value, (type, start, end) => {
		output += type === tokenTypes.Comment ? " " : value.slice(start, end);
	});
	return stripped(output);
});

// The pinned grammar drops IE hacks such as \9 from keywords. An identifier that
// keeps an escape after decoding is never a keyword, so a plain identifier stands
// in for it. Substitute only for grammar checking; keep the original value in the
// cascade.
function grammarValue(value: string): string {
	return rewritten(value, ({ type, text }) =>
		type === tokenTypes.Ident && text.includes("\\") ? "x-escaped" : undefined,
	);
}

const COLORED = /^(?:color|-webkit-text-fill-color|background(?:-color|-image)?)$/;
const BLACK: Color = { paint: [0, 0, 0], alpha: 1 };
// Reads a colour for its syntax alone.
const SYNTAX: ColorScope = {
	current: BLACK,
	dark: false,
	measure: (text) => component(text, () => {}),
	disputed: () => true,
	refuse() {},
};

// The value with each colour resolved, as the extended grammar expects, except
// currentcolor alone, which an inherited value keeps.
function inPixels(value: string, scope: ColorScope): string {
	return rewritten(value, (part) => {
		const color = part.name === "currentcolor" ? undefined : colorOf(part, scope);
		return color && colorText(color);
	});
}

function grammarSyntax(property: string, value: string): Syntax {
	if (!lexer.getProperty(property)) return "valid";
	if (unknownUnit(value)) return "dropped";
	let checked = grammarValue(value);
	let disputed = false;
	if (COLORED.test(property))
		checked = inPixels(checked, {
			...SYNTAX,
			disputed: () => {
				disputed = true;
				return true;
			},
		});
	try {
		const result = lexer.matchProperty(property, checked);
		if (!matches(result) || !validCalculations(property, checked)) return "dropped";
		return disputed || oneEngine(result) ? "disputed" : "valid";
	} catch (error) {
		if (error instanceof ContentError) throw error;
		/* Keep unmodelled values conservative. */
		return "valid";
	}
}

// Functions that the engines take in place of any value or of a number and that
// this model does not evaluate. One engine alone takes some of them.
const ANY_VALUE = /^(?:--.*|if|inherit|random-item|ident)$/s;
const ANY_NUMBER = /^(?:random|progress|sibling-index|sibling-count|calc-mix)$/;
const ONE_ENGINE = /^(?:inherit|random-item|ident|calc-mix)$/;

function unmodelled(property: string, value: string): string[] {
	if (!lexer.getProperty(property)) return [];
	return valueTokens(value)
		.map((token) => functionName(token) ?? "")
		.filter(
			(name) =>
				ANY_NUMBER.test(name) ||
				// The font rules read inherit() both ways.
				(ANY_VALUE.test(name) && !(name === "inherit" && FONT_PROPERTY.test(property))),
		);
}

// How the engines take a value without references.
const syntaxOf = (property: string, value: string): Syntax => knownSyntax(`${property}:${value}`);
const knownSyntax = /* @__PURE__ */ remembered((declaration): Syntax => {
	const [property = ""] = declaration.split(":", 1);
	const value = declaration.slice(property.length + 1);
	const functions = unmodelled(property, value);
	if (!functions.length) return grammarSyntax(property, value);
	const kept = functions.some((name) => ONE_ENGINE.test(name)) ? "disputed" : "valid";
	if (functions.some((name) => ANY_VALUE.test(name)))
		return wellFormed(value) && !braced(value) ? kept : "dropped";
	return ["1", "1px", "1%", "1deg"].some((sample) => {
		const sampled = rewritten(value, ({ type, name, parts }) => {
			if (type !== tokenTypes.Function || !ANY_NUMBER.test(name)) return undefined;
			if (name.startsWith("sibling-")) return parts.length ? undefined : "1";
			return name === "progress" ? "1" : sample;
		});
		return grammarSyntax(property, sampled) !== "dropped";
	})
		? kept
		: "dropped";
});

function declarations(
	ast: CssNode | undefined,
	nextOrder: () => number,
	rawValues: ReadonlyMap<CssNode, string>,
): Declaration[] {
	const result: Declaration[] = [];
	if (ast?.type !== "Block" && ast?.type !== "DeclarationList") return result;
	let unfollowed = 0;
	for (const node of ast.children) {
		if (node.type !== "Declaration") continue;
		const name = ident.decode(node.property);
		const property = name.startsWith("--") ? name : asciiLower(name);
		if (FONT_PROPERTY.test(property)) unfollowed++;
		if (!PROPERTIES.has(property) && !property.startsWith("--")) continue;
		const raw = rawValues.get(node.value);
		// The pinned parser leaves a value with a typed attr() or an if() raw. Both
		// engines drop a value that holds a block in braces.
		if (
			node.value.type === "Raw" &&
			!property.startsWith("--") &&
			(raw === undefined || !(deferred(raw) || unmodelled(property, raw).length) || braced(raw))
		)
			continue;
		// Only !important is a flag; the pinned parser also takes any other
		// "!" and identifier, which CSS keeps in the value and then rejects.
		if (
			raw === undefined ||
			(typeof node.important === "string" &&
				ident.decode(node.important).replace(/[A-Z]/g, (letter) => letter.toLowerCase()) !==
					"important")
		)
			continue;
		const value = lexicalValue(closedValue(raw));
		// A grammar-invalid value never participates in the CSS cascade. Custom
		// properties and deferred substitutions remain unknown until computed use;
		// they must not revive an earlier declaration when substitution fails.
		const syntax =
			!property.startsWith("--") && !deferred(value)
				? syntaxOf(property, value)
				: wellFormed(value)
					? substitutionSyntax(value)
					: "dropped";
		if (syntax === "dropped") continue;
		const font = fontSyntax(property, value);
		if (font === "dropped") continue;
		const disputed = syntax === "disputed" || font === "disputed";
		if (FONT_PROPERTY.test(property) && followed(value)) unfollowed--;
		const order = nextOrder();
		result.push({
			property,
			value,
			important: Boolean(node.important),
			specificity: 0,
			order,
			layer: [],
			inline: false,
			hint: false,
			// One engine may drop a disputed declaration as it parses it while the
			// other keeps it.
			uncertain: disputed ? [order] : [],
		});
	}
	// Browsers may apply a font declaration that the checks above drop or that this
	// model does not follow. "all" stands for it and leaves the font size uncertain.
	if (unfollowed)
		result.push({
			property: "all",
			value: "",
			important: false,
			specificity: 0,
			order: nextOrder(),
			layer: [],
			inline: false,
			hint: false,
			uncertain: [],
		});
	return result;
}

const DYNAMIC = new Set("hover focus focus-within focus-visible active visited".split(" "));
const STRUCTURAL = new Set(
	"root empty first-child last-child only-child first-of-type last-of-type only-of-type nth-child nth-last-child nth-of-type nth-last-of-type".split(
		" ",
	),
);

// Pseudo-elements whose boxes never hold the element's own text at rest, as
// ::first-line and ::first-letter do. CSS 2 also wrote :before and :after.
const BOXES = new Set(
	"before after marker placeholder file-selector-button backdrop selection target-text spelling-error grammar-error highlight search-text cue cue-region part slotted view-transition view-transition-group view-transition-image-pair view-transition-old view-transition-new column scroll-marker scroll-marker-group scroll-button picker picker-icon checkmark".split(
		" ",
	),
);
// Boxes both engines parse. Another one may make its whole rule invalid.
const COMMON_BOXES = new Set(
	"before after marker placeholder file-selector-button backdrop selection".split(" "),
);
const KNOWN_PSEUDO_CLASSES = new Set([
	...DYNAMIC,
	...STRUCTURAL,
	..."link any-link before after first-line first-letter".split(" "),
]);

// Selectors 4: an argument list counts its most specific selector, and
// :where() counts nothing.
function specificity(node: CssNode): number {
	if (node.type === "SelectorList") {
		let most = 0;
		for (const child of node.children) most = Math.max(most, specificity(child));
		return most;
	}
	if (node.type !== "Selector") return 0;
	let total = 0;
	for (const part of node.children) {
		if (part.type === "IdSelector") total += 1_000_000;
		else if (part.type === "ClassSelector" || part.type === "AttributeSelector") total += 1_000;
		else if (part.type === "TypeSelector") total += /(?:^|\|)\*$/.test(part.name) ? 0 : 1;
		else if (part.type === "PseudoElementSelector") total++;
		else if (part.type === "PseudoClassSelector") {
			const name = asciiLower(ident.decode(part.name));
			const argument = part.children?.first;
			if (name === "where") continue;
			if (["is", "not", "has"].includes(name)) total += argument ? specificity(argument) : 0;
			else if (["before", "after", "first-line", "first-letter"].includes(name)) total++;
			else
				total +=
					1_000 +
					(argument?.type === "Nth" && argument.selector ? specificity(argument.selector) : 0);
		}
	}
	return total;
}

// The pinned parser and matcher lowercase all of Unicode, while CSS and HTML
// fold only ASCII, so they may match a name the engines never match.
const foldsApart = (name: string): boolean => name.toLowerCase() !== asciiLower(name);

// The query for a selector's resting matches, or none when it never styles an
// element's own text at rest. A selector the model cannot match exactly, or
// one an engine may reject, matches an uncertain superset.
function staticSelector(selector: CssNode): {
	query: string | undefined;
	specificity: number;
	uncertain: boolean;
} {
	const original = generate(selector);
	if (original.length > 128) throw new ContentError("STRUCTURE_LIMIT");
	let combinators = 0;
	let skipped = false;
	let doubtful = false;
	let unsupportedCombinator = false;
	walk(selector, (part) => {
		if (part.type === "Combinator") {
			if (++combinators > 8) throw new ContentError("STRUCTURE_LIMIT");
			unsupportedCombinator ||= ![" ", ">", "+", "~"].includes(part.name);
		}
		doubtful ||=
			(part.type === "TypeSelector" && part.name.includes("|")) ||
			(part.type === "AttributeSelector" && part.name.name.includes("|"));
		if (part.type !== "PseudoClassSelector" && part.type !== "PseudoElementSelector") return;
		const name = asciiLower(ident.decode(part.name));
		if (part.type === "PseudoClassSelector") {
			// Dynamic states are not the resting rendering.
			skipped ||= DYNAMIC.has(name) || name === "before" || name === "after";
			doubtful ||= !KNOWN_PSEUDO_CLASSES.has(name);
		} else if (BOXES.has(name) || name.startsWith("-")) {
			skipped = true;
			doubtful ||= !COMMON_BOXES.has(name) && !name.startsWith("-webkit-");
		} else doubtful ||= name !== "first-line" && name !== "first-letter";
	});
	if (selector.type !== "Selector") return { query: undefined, specificity: 0, uncertain: true };
	const weight = specificity(selector);
	if (skipped)
		return { query: undefined, specificity: weight, uncertain: doubtful || unsupportedCombinator };
	if (unsupportedCombinator) return { query: "*", specificity: weight, uncertain: true };
	const parts: string[] = [];
	let compound = "";
	let uncertain = false;
	for (const part of selector.children) {
		if (part.type === "Combinator") {
			parts.push(compound || "*", part.name);
			compound = "";
		} else if (part.type === "IdSelector" || part.type === "ClassSelector") {
			compound += generate(part);
		} else if (part.type === "AttributeSelector") {
			const value =
				part.value?.type === "String"
					? part.value.value
					: part.value?.type === "Identifier"
						? ident.decode(part.value.name)
						: "";
			uncertain ||= foldsApart(ident.decode(part.name.name)) || foldsApart(value);
			if (part.name.name.includes("|")) uncertain = true;
			else compound += generate(part);
		} else if (part.type === "TypeSelector") {
			uncertain ||= part.name.includes("|") || foldsApart(ident.decode(part.name));
			compound += part.name.includes("|") ? "*" : generate(part);
		} else if (part.type === "PseudoClassSelector") {
			const name = asciiLower(ident.decode(part.name));
			if (name === "link" || name === "any-link") compound += ":is(a[href])";
			else if (
				STRUCTURAL.has(name) &&
				(!part.children ||
					[...part.children].every((child) => child.type === "Nth" && !child.selector))
			)
				compound += generate(part);
			// An unsupported whole pseudo is removed, including its arguments.
			// In particular, never run :has or turn a nested negation into a narrower selector.
			else uncertain = true;
		} else uncertain = true;
	}
	parts.push(compound || "*");
	return { query: parts.join(""), specificity: weight, uncertain };
}

function mediaConditions(prelude: CssNode | null): (string | undefined)[] {
	if (prelude?.type !== "AtrulePrelude") return [];
	const list = prelude.children.first;
	if (list?.type !== "MediaQueryList") return [];
	const result: (string | undefined)[] = [];
	for (const query of list.children) {
		if (query.type !== "MediaQuery") continue;
		const type = query.mediaType?.toLowerCase();
		const not = query.modifier?.toLowerCase() === "not";
		if (
			(type && !["all", "screen"].includes(type) && !not) ||
			(not && ["screen", "all"].includes(type ?? "") && !query.condition)
		)
			continue;
		if (not && type && !["all", "screen"].includes(type)) return [undefined];
		if (
			!query.condition &&
			((!not && (!type || type === "all" || type === "screen")) || (not && type === "print"))
		)
			return [undefined];
		result.push(`media:${ident.decode(generate(query)).toLowerCase().replace(/\s+/g, " ")}`);
	}
	return result;
}

function styles(
	root: Document,
	elements: Element[],
): { branches: StyleBranch[]; registered: boolean; unsure: boolean } {
	const rawValues = new Map<CssNode, string>();
	const result = new Map<string, StyleBranch>();
	result.set("[]", { conditions: [], values: new Map(), layers: [] });
	let bytes = 0;
	let selectors = 0;
	let assignments = 0;
	let order = 0;
	let astNodes = 0;
	let matchWork = 0;
	let registered = false;
	let unsure = false;
	function matchStep(amount = 1): void {
		matchWork += amount;
		if (matchWork > MAX_MATCH_WORK) throw new ContentError("STRUCTURE_LIMIT");
	}
	function text(node: AnyNode): string {
		matchStep();
		if (isText(node)) {
			matchStep(node.data.length);
			return node.data;
		}
		return "children" in node ? node.children.map(text).join("") : "";
	}
	// The pinned matcher still evaluates the selector. Its public adapter counts
	// actual DOM operations, including sibling walks in structural pseudo-classes.
	const adapter: NonNullable<Options<AnyNode, Element>["adapter"]> = {
		isTag(node): node is Element {
			matchStep();
			return isTag(node);
		},
		getAttributeValue(node, name) {
			matchStep();
			return node.attribs[name];
		},
		getChildren(node) {
			matchStep();
			return "children" in node ? node.children : [];
		},
		getName(node) {
			matchStep();
			return node.name;
		},
		getParent(node) {
			matchStep();
			return node.parent;
		},
		getSiblings(node) {
			matchStep();
			return node.parent?.children ?? [node];
		},
		prevElementSibling(node) {
			for (let previous = node.prev; previous; previous = previous.prev) {
				matchStep();
				if (isTag(previous)) return previous;
			}
			return null;
		},
		getText: text,
		hasAttrib(node, name) {
			matchStep();
			return Object.hasOwn(node.attribs, name);
		},
		removeSubsets(nodes) {
			const unique = new Set(nodes);
			return [...unique].filter((node) => {
				for (let parent = node.parent; parent; parent = parent.parent) {
					matchStep();
					if (unique.has(parent)) return false;
				}
				return true;
			});
		},
	};
	function css(source: string, context: "stylesheet" | "declarationList"): CssNode | undefined {
		if (context === "stylesheet") {
			bytes += Buffer.byteLength(source);
			if (bytes > 32_768) throw new ContentError("STRUCTURE_LIMIT");
		}
		const ast = cssAst(source, context);
		if (ast)
			walk(ast, (node) => {
				if (++astNodes > 100_000) throw new ContentError("STRUCTURE_LIMIT");
				const atrule = node.type === "Atrule" ? asciiLower(ident.decode(node.name)) : undefined;
				// Nested selectors and scope need their own selector/condition model.
				// Refuse the body rather than discard rules that can hide its text.
				if (atrule === "scope") throw new ContentError("STRUCTURE_LIMIT");
				registered ||= atrule === "property";
				if (node.type === "Rule")
					for (const child of node.block.children) {
						if (child.type === "Rule" || child.type === "Atrule")
							throw new ContentError("STRUCTURE_LIMIT");
						// The pinned parser recovers some valid nested selectors as Raw.
						// Only block children count: a custom-property value may hold braces.
						if (child.type === "Raw")
							tokenize(child.value, (type) => {
								if (type === tokenTypes.LeftCurlyBracket) throw new ContentError("STRUCTURE_LIMIT");
							});
					}
				if (node.type === "Declaration" && node.value.loc)
					rawValues.set(
						node.value,
						source.slice(node.value.loc.start.offset, node.value.loc.end.offset),
					);
			});
		return ast;
	}
	function branchFor(conditions: string[]): StyleBranch {
		const normalized = [...new Set(conditions)].sort();
		const key = JSON.stringify(normalized);
		let branch = result.get(key);
		if (!branch) {
			if (result.size > 128) throw new ContentError("STRUCTURE_LIMIT");
			branch = { conditions: normalized, values: new Map(), layers: [] };
			result.set(key, branch);
		}
		return branch;
	}
	function assign(target: Element, values: Declaration[], conditions: string[]): void {
		// A rule may place a box at no cost, but not repeat that.
		const placing = values.filter(({ property }) => PLACING.has(property)).length;
		assignments += values.length - Math.min(placing, PLACING.size);
		if (assignments > 50_000) throw new ContentError("STRUCTURE_LIMIT");
		const branch = branchFor(conditions);
		branch.values.set(target, [...(branch.values.get(target) ?? []), ...values]);
	}
	type LayerScope = { path: readonly number[]; names: Map<string, LayerScope> };
	const outerLayer: LayerScope = { path: [], names: new Map() };
	let layerOrder = 0;
	function childLayer(parent: LayerScope, name?: string): LayerScope {
		matchStep(parent.path.length + 1);
		if (parent.path.length >= 32) throw new ContentError("STRUCTURE_LIMIT");
		const previous = name === undefined ? undefined : parent.names.get(name);
		if (previous) return previous;
		const child: LayerScope = { path: [...parent.path, ++layerOrder], names: new Map() };
		if (name !== undefined) parent.names.set(name, child);
		return child;
	}
	function namedLayer(parent: LayerScope, name: string): LayerScope {
		// Split the grammar's dotted name without splitting an escaped identifier dot.
		for (const part of name.match(/(?:\\(?:[0-9a-f]{1,6}\s?|[\s\S])|[^.])+/gi) ?? [])
			parent = childLayer(parent, ident.decode(part));
		return parent;
	}
	function declareLayer(layer: LayerScope, conditions: string[]): LayerScope {
		branchFor(conditions).layers.push({ path: layer.path, order: ++order });
		return layer;
	}
	function rules(
		ast: CssNode | undefined,
		conditions: string[] = [],
		layer: LayerScope = outerLayer,
	): void {
		if (ast?.type !== "StyleSheet" && ast?.type !== "Block") return;
		for (const node of ast.children) {
			if (node.type === "Atrule") {
				const name = ident.decode(node.name).toLowerCase();
				if (name === "media") {
					for (const condition of mediaConditions(node.prelude))
						rules(
							node.block ?? undefined,
							condition ? [...conditions, condition] : conditions,
							layer,
						);
				} else if (name === "layer") {
					const layers: LayerScope[] = [];
					if (node.prelude?.type === "AtrulePrelude")
						for (const list of node.prelude.children)
							if (list.type === "LayerList")
								for (const item of list.children)
									if (item.type === "Layer")
										layers.push(declareLayer(namedLayer(layer, item.name), conditions));
					if (node.block && (!node.prelude || layers.length === 1))
						rules(node.block, conditions, layers[0] ?? declareLayer(childLayer(layer), conditions));
				} else if ((name === "supports" || name === "container") && node.prelude)
					rules(
						node.block ?? undefined,
						[...conditions, `${name}:${generate(node.prelude)}`],
						layer,
					);
				// Imports, font faces and keyframes never contribute static text styling or fetches.
				continue;
			}
			if (node.type !== "Rule" || node.prelude.type !== "SelectorList") continue;
			const values = declarations(node.block, () => ++order, rawValues).map((value) => ({
				...value,
				layer: layer.path,
			}));
			if (values.every(({ property }) => PLACING.has(property))) {
				unsure ||= values.length > 0;
				continue;
			}
			const matched = [...node.prelude.children].map((selector) => {
				if (++selectors > 128) throw new ContentError("STRUCTURE_LIMIT");
				const query = staticSelector(selector);
				if (query.query === undefined) return { ...query, targets: [] as Element[] };
				try {
					return {
						...query,
						targets: selectAll<AnyNode, Element>(query.query, root.children, { adapter }),
					};
				} catch (error) {
					if (error instanceof ContentError) throw error;
					// An unmodelled selector falls back to an uncertain universal superset.
					return { ...query, uncertain: true, targets: elements };
				}
			});
			// Both engines drop a whole rule when one of its selectors is invalid.
			const rule = matched.some((query) => query.uncertain) ? ++order : undefined;
			for (const query of matched) {
				const group = query.uncertain ? ++order : rule;
				const ranked = values.map((value) => ({
					...value,
					specificity: query.specificity,
					uncertain: group === undefined ? value.uncertain : [...value.uncertain, group],
				}));
				unsure ||= ranked.some(
					({ property, uncertain }) =>
						uncertain.length > 0 && (property === "display" || PLACING.has(property)),
				);
				for (const target of query.targets) assign(target, ranked, conditions);
			}
		}
	}
	for (const element of elements) {
		if (element.name === "style")
			rules(
				css(
					element.children
						.filter(isText)
						.map((node) => node.data)
						.join(""),
					"stylesheet",
				),
			);
	}
	for (const element of elements) {
		const inline = element.attribs.style;
		if (inline)
			assign(
				element,
				declarations(css(inline, "declarationList"), () => ++order, rawValues).map((value) => ({
					...value,
					specificity: 1_000_000_000,
					inline: true,
				})),
				[],
			);
	}
	return { branches: [...result.values()], registered, unsure };
}

// HTML's rules for parsing a legacy colour value, which never tokenize CSS:
// https://html.spec.whatwg.org/multipage/common-microsyntaxes.html#rules-for-parsing-a-legacy-colour-value
function legacyColor(value: string): string | undefined {
	if (!value) return undefined;
	let input = stripped(value);
	const keyword = asciiLower(input);
	if (keyword === "transparent") return undefined;
	const digits = NAMED.get(keyword);
	if (digits) return digits;
	if (/^#[\da-f]{3}$/i.test(input))
		return [...input.slice(1).toLowerCase()].map((digit) => digit + digit).join("");
	input = input.replace(/[\u{10000}-\u{10ffff}]/gu, "00").slice(0, 128);
	if (input.startsWith("#")) input = input.slice(1);
	input = input.replace(/[^\da-f]/gi, "0");
	while (input.length === 0 || input.length % 3) input += "0";
	let length = input.length / 3;
	let components = [0, 1, 2].map((index) => input.slice(index * length, (index + 1) * length));
	if (length > 8) {
		components = components.map((component) => component.slice(length - 8));
		length = 8;
	}
	while (length > 2 && components.every((component) => component.startsWith("0"))) {
		components = components.map((component) => component.slice(1));
		length--;
	}
	return components
		.map((component) => component.slice(0, 2).padStart(2, "0").toLowerCase())
		.join("");
}

function compareLayers(a: readonly number[], b: readonly number[]): number {
	for (let index = 0; index < Math.max(a.length, b.length); index++) {
		// Unlayered declarations form the implicit last layer, also inside nested layers.
		const difference = (a[index] ?? Infinity) - (b[index] ?? Infinity);
		if (difference && !Number.isNaN(difference)) return difference;
	}
	return 0;
}

function precedence(a: Declaration, b: Declaration): number {
	return (
		Number(!a.userAgent) - Number(!b.userAgent) ||
		Number(!a.hint) - Number(!b.hint) ||
		Number(a.important) - Number(b.important) ||
		Number(a.inline) - Number(b.inline) ||
		compareLayers(a.layer, b.layer) * (a.important ? -1 : 1) ||
		a.specificity - b.specificity ||
		a.order - b.order
	);
}

function winning(
	values: Declaration[],
	source: Source,
	spend: (count: number) => void,
): Map<string, Winner> {
	const groups = new Map<string, Declaration[]>();
	const add = (key: string, declaration: Declaration): void => {
		spend(1);
		const group = groups.get(key) ?? [];
		group.push(declaration);
		groups.set(key, group);
	};
	for (const declaration of values) {
		const { property } = declaration;
		if (!PROPERTIES.has(property)) continue;
		// The shorthand also resets the line height. This group holds the winner of
		// both, while "line-height" holds the winning longhand alone.
		if (property === "font" || property === "line-height") add("font", declaration);
		if (property === "font") add("font-size", declaration);
		else if (property === "background") for (const key of BACKGROUND) add(key, declaration);
		else add(ALIASES.get(property) ?? property, declaration);
	}
	// A shorthand resolves once for all its longhands.
	const texts = new Map<Declaration, string | undefined>();
	const resolve = (declaration: Declaration): string | undefined => {
		if (!texts.has(declaration)) texts.set(declaration, resolved(declaration, source, spend));
		return texts.get(declaration);
	};
	const result = new Map<string, Winner>();
	for (const [key, group] of groups) {
		const declaration = cascaded(group, resolve, spend);
		if (declaration) result.set(key, { ...declaration, text: resolve(declaration) });
	}
	return result;
}

function defaulting(value: string | undefined): string | undefined {
	const keyword = value === undefined ? undefined : comparisonValue(value).toLowerCase();
	return keyword && /^(?:inherit|initial|unset|revert|revert-layer)$/.test(keyword)
		? keyword
		: undefined;
}

function cascaded(
	group: Declaration[],
	resolve: (declaration: Declaration) => string | undefined,
	spend: (count: number) => void,
): Declaration | undefined {
	let candidates = group.sort((a, b) => {
		spend(1);
		return precedence(b, a);
	});
	while (candidates.length) {
		const declaration = candidates[0];
		if (!declaration) break;
		const value = defaulting(resolve(declaration));
		// Revert discards the author origin, not just this declaration.
		if (value === "revert") {
			candidates = candidates.filter((candidate) => candidate.userAgent);
			continue;
		}
		if (value === "revert-layer") {
			candidates = candidates.filter((candidate) => {
				spend(1);
				return (candidate.userAgent && !declaration.userAgent) ||
					(candidate.hint && !declaration.hint)
					? true
					: declaration.inline && declaration.important
						? !candidate.inline
						: !candidate.inline && compareLayers(candidate.layer, declaration.layer) < 0;
			});
			continue;
		}
		return declaration;
	}
	return undefined;
}

function variable(variables: Variables, name: string): VariableValue {
	for (let layer: Variables | undefined = variables; layer; layer = layer.parent) {
		if (layer.own.has(name)) return layer.own.get(name);
	}
	return undefined;
}

type Token = { type: number; raw: string; start: number; end: number };

function valueTokens(value: string): Token[] {
	const tokens: Token[] = [];
	tokenize(value, (type, start, end) => {
		tokens.push({ type, raw: value.slice(start, end), start, end });
	});
	return tokens;
}

// CSS names a function by its whole decoded identifier, ignoring ASCII case.
// A string or URL is one opaque token, and -var( or x-env( is another function.
function functionName(token: Token | undefined): string | undefined {
	return token?.type === tokenTypes.Function
		? ident.decode(token.raw.slice(0, -1)).replace(/[A-Z]/g, (letter) => letter.toLowerCase())
		: undefined;
}

const SUBSTITUTIONS = new Set(["var", "env", "attr"]);

function deferred(value: string): boolean {
	return valueTokens(value).some((token) => SUBSTITUTIONS.has(functionName(token) ?? ""));
}

// A custom property name is the decoded identifier, compared case-sensitively.
function customName(token: Token | undefined): string | undefined {
	const name = token?.type === tokenTypes.Ident ? ident.decode(token.raw) : "";
	return name.length > 2 && name.startsWith("--") ? name : undefined;
}

function significant(token: Token | undefined): boolean {
	return (
		token !== undefined && token.type !== tokenTypes.WhiteSpace && token.type !== tokenTypes.Comment
	);
}

// The var() at tokens[index]: the indexes of its first top-level comma and its
// matching parenthesis, and its name when no other token precedes the fallback.
function reference(
	tokens: readonly Token[],
	index: number,
): { name: string | undefined; comma: number; close: number } {
	const open = [")"];
	const named: Token[] = [];
	let comma = -1;
	for (let position = index + 1; position < tokens.length; position++) {
		const token = tokens[position];
		if (!token) break;
		const closer = OPENERS.get(token.type);
		if (closer) open.push(closer);
		else if (CLOSERS.get(token.type) === open.at(-1)) {
			open.pop();
			if (!open.length) {
				const name = named.length === 1 ? customName(named[0]) : undefined;
				return { name, comma, close: position };
			}
		}
		if (comma >= 0) continue;
		if (open.length === 1 && token.type === tokenTypes.Comma) comma = position;
		else if (significant(token)) named.push(token);
	}
	return { name: undefined, comma, close: -1 };
}

// The significant top-level tokens from tokens[from] up to tokens[to]; a nested
// block counts as its opening token.
function topLevel(tokens: readonly Token[], from: number, to: number): Token[] {
	const head: Token[] = [];
	let depth = 0;
	for (let position = from; position < to; position++) {
		const token = tokens[position];
		if (!token) break;
		if (!depth && significant(token)) head.push(token);
		if (OPENERS.has(token.type)) depth++;
		else if (CLOSERS.has(token.type)) depth--;
	}
	return head;
}

function braced(value: string): boolean {
	const tokens = valueTokens(value);
	return topLevel(tokens, 0, tokens.length).some(
		({ type }) => type === tokenTypes.LeftCurlyBracket,
	);
}

type Syntax = "valid" | "disputed" | "dropped";

// What each var(), env() and attr() names before its fallback. Both engines
// drop a declaration with an empty reference or an env() that names nothing as
// they parse it. One engine drops a declaration with another invalid reference
// or an env() index and the other keeps it.
function substitutionSyntax(value: string): Syntax {
	const tokens = valueTokens(value);
	let syntax: Syntax = "valid";
	for (let index = 0; index < tokens.length; index++) {
		const name = functionName(tokens[index]);
		if (name === undefined || !SUBSTITUTIONS.has(name)) continue;
		const { comma, close } = reference(tokens, index);
		const head = topLevel(tokens, index + 1, comma >= 0 ? comma : close);
		const [first, ...rest] = head;
		let verdict: Syntax;
		if (!first) verdict = "dropped";
		else if (name === "var")
			verdict = head.length === 1 && customName(first) ? "valid" : "disputed";
		else if (name === "env")
			verdict =
				first.type !== tokenTypes.Ident
					? "dropped"
					: !rest.length
						? "valid"
						: rest.every((token) => token.type === tokenTypes.Number && /^\d+$/.test(token.raw))
							? "disputed"
							: "dropped";
		else verdict = attributeReference(tokens, head)?.disputed === false ? "valid" : "disputed";
		if (verdict === "dropped") return verdict;
		if (verdict === "disputed") syntax = verdict;
	}
	return syntax;
}

type AttributeReference = {
	name: string;
	// A mail has no attributes in a namespace.
	foreign: boolean;
	// A unit, "number", "raw-string", "type" with a syntax, or empty when omitted.
	type: string;
	syntax?: string;
	// One engine drops this form as it parses the declaration.
	disputed: boolean;
};
const SYNTAX_TYPE =
	/^(?:<(?:angle|color|custom-ident|image|integer|length|length-percentage|number|percentage|resolution|string|time|transform-function|url)>[+#]?|<transform-list>)$/;
const SYNTAX_WORD = /^(?:--|-?[A-Za-z_\u0080-\uffff])[\w\u0080-\uffff-]*[+#]?$/;

function syntaxComponents(syntax: string): string[] | undefined {
	const components = syntax.split("|").map((component) => component.trim());
	return components.every((component) =>
		component.startsWith("<")
			? SYNTAX_TYPE.test(component)
			: SYNTAX_WORD.test(component) &&
				!/^(?:default|inherit|initial|revert(?:-layer|-rule)?|unset)[+#]?$/i.test(component),
	)
		? components
		: undefined;
}

function matchesComponent(component: string, value: string, source: Source): boolean {
	// One engine reads a transform list as the transform property does.
	if (component === "<transform-list>" && asciiLower(value) === "none")
		return source.ask("attribute");
	if (component.startsWith("<")) {
		const checked = grammarValue(value);
		const scope = { ...SYNTAX, disputed: () => source.ask("engine") };
		const colored = /^<(?:color|image)/.test(component) ? inPixels(checked, scope) : checked;
		return (
			matches(lexer.match(component, colored)) &&
			// The pinned grammar does not check the type of a calculation.
			(!valueTokens(value).some((token) => MATH_FUNCTIONS.has(functionName(token) ?? "")) ||
				source.ask("calculation"))
		);
	}
	// A word compares by case, unlike a keyword of the pinned grammar.
	const [, word, multiplier] = component.match(/^(.*?)([+#]?)$/) ?? [];
	const words = valueTokens(value).filter(significant);
	return (
		(multiplier === "+"
			? words.length > 0
			: multiplier
				? words.length % 2 === 1
				: words.length === 1) &&
		words.every(({ type, raw }, index) =>
			multiplier === "#" && index % 2
				? type === tokenTypes.Comma
				: type === tokenTypes.Ident && ident.decode(raw) === word,
		)
	);
}

// attr( [ [ <ident> | '*' ]? '|' ]? <ident> <attr-type>? , ... )
function attributeReference(
	tokens: readonly Token[],
	head: readonly Token[],
): AttributeReference | undefined {
	const delim = (token: Token | undefined, raw: string): boolean =>
		token?.type === tokenTypes.Delim && token.raw === raw;
	const prefixed = head[0]?.type === tokenTypes.Ident || delim(head[0], "*");
	const bar = delim(head[0], "|") ? 0 : prefixed && delim(head[1], "|") ? 1 : -1;
	const [named, type, ...rest] = head.slice(bar + 1);
	if (named?.type !== tokenTypes.Ident || rest.length) return undefined;
	const common = { name: ident.decode(named.raw), foreign: bar > 0, disputed: bar >= 0 };
	if (!type) return { ...common, type: "" };
	if (type.type === tokenTypes.Ident || delim(type, "%"))
		return { ...common, type: asciiLower(ident.decode(type.raw)) };
	if (functionName(type) !== "type") return undefined;
	const open = tokens.indexOf(type);
	const syntax = tokens
		.slice(open + 1, reference(tokens, open).close)
		.filter((token) => token.type !== tokenTypes.Comment)
		.map((token) => token.raw)
		.join("")
		.trim();
	return syntax === "*" || syntaxComponents(syntax)
		? { ...common, type: "type", syntax }
		: undefined;
}

// Substitution can nest a value more deeply than any source text.
function boundedNesting(
	value: string,
	spend: (count: number) => void,
	most: number = MAX_NESTING,
): void {
	if ((value.match(/[([{]/g)?.length ?? 0) <= most) return;
	spend(value.length);
	let depth = 0;
	tokenize(value, (type) => {
		if (OPENERS.has(type) && ++depth > most) throw new ContentError("STRUCTURE_LIMIT");
		if (CLOSERS.has(type)) depth = Math.max(0, depth - 1);
	});
}

const ENVIRONMENT =
	/^(?:(safe-area-inset|safe-area-max-inset|fullscreen-inset)-(?:top|right|bottom|left)|(titlebar-area)-(?:x|y|width|height)|(keyboard-inset)-(?:top|right|bottom|left|width|height)|(fullscreen-auto-hide-duration)|(preferred-text-scale))$/;
const INDEXED_ENVIRONMENT = /^(viewport-segment)-(?:width|height|top|right|bottom|left)$/;

// A browser that knows an environment variable has a zero inset in a plain
// window. Every other name is as missing as an unset custom property.
function environment(head: readonly Token[], source: Source): string | undefined {
	const name = ident.decode(head[0]?.raw ?? "");
	const match = name.match(head.length > 1 ? INDEXED_ENVIRONMENT : ENVIRONMENT);
	const group = match?.slice(1).find((part) => part !== undefined);
	if (group === undefined || !source.ask(group)) return undefined;
	return group === "preferred-text-scale" ? "1" : group.endsWith("-duration") ? "0s" : "0px";
}

function trimmed(value: string): string {
	const tokens = valueTokens(value);
	const first = tokens.find(significant);
	const last = tokens.findLast(significant);
	return first && last ? value.slice(first.start, last.end) : "";
}

// The element's own attribute as the reference types it: undefined selects the
// fallback, and false makes the whole declaration invalid without one.
function attributeValue(
	{ name: written, foreign, type, syntax }: AttributeReference,
	source: Source,
	spend: (count: number) => void,
	depth: number,
): VariableValue | false {
	if (foreign) return undefined;
	const name = asciiLower(written);
	// One engine compares the names in a cycle by case.
	const position = (names: readonly string[]): number =>
		names.findIndex(
			(other) => other === written || (asciiLower(other) === name && !source.ask("attribute")),
		);
	// An attribute that its own fallback reads is a cycle, but one engine still
	// takes the inner fallback of an untyped reference.
	if (position(source.falling) >= 0) return type || source.ask("attribute") ? false : undefined;
	const raw = Object.hasOwn(source.attributes, name) ? source.attributes[name] : undefined;
	if (raw === undefined) return undefined;
	spend(raw.length);
	if (!type || type === "raw-string") return string.encode(raw);
	if (syntax === undefined) {
		const unit = type === "number" ? "" : type;
		if (unit && unit !== "%" && !knownUnit(unit)) return undefined;
		// One engine reads a leading number, the other a single number between spaces.
		const tokens = valueTokens(raw).filter((token) => token.type !== tokenTypes.Comment);
		const [only, ...others] = tokens.filter(significant);
		const leading = tokens[0]?.type === tokenTypes.Number ? tokens[0].raw : undefined;
		const single = !others.length && only?.type === tokenTypes.Number ? only.raw : undefined;
		const number = leading === single || source.ask("attribute") ? leading : single;
		return number === undefined ? undefined : `${number}${unit}`;
	}
	const cycle = position(source.active);
	if (cycle >= 0) {
		for (const member of source.active.slice(cycle)) source.cyclic.add(member);
		return undefined;
	}
	const value = lexicalValue(closedValue(raw));
	if (value.length > 4_096) return null;
	const tokens = valueTokens(value);
	if (
		!wellFormed(value) ||
		topLevel(tokens, 0, tokens.length).some(
			(token) => token.type === tokenTypes.Semicolon || token.raw === "!",
		)
	)
		return syntax !== "*" || source.ask("attribute") ? undefined : false;
	source.active.push(written);
	const result = substituted(value, source, spend, depth + 1);
	source.active.pop();
	if (source.cyclic.delete(written)) return undefined;
	if (typeof result !== "string") return result;
	if (syntax === "*") return defaulting(result) && source.ask("attribute") ? undefined : result;
	const typed = trimmed(result);
	const component = syntaxComponents(syntax)?.find((each) => matchesComponent(each, typed, source));
	if (component === undefined) return undefined;
	const [only, ...others] = valueTokens(typed);
	// A unitless zero computes to a length.
	return component.startsWith("<length") && only?.type === tokenTypes.Number && !others.length
		? `${typed}px`
		: typed;
}

function substituted(
	value: string,
	source: Source,
	spend: (count: number) => void,
	depth = 0,
): VariableValue {
	if (depth > MAX_NESTING) return null;
	spend(value.length);
	const tokens = valueTokens(value);
	// The length bound applies to substitution; a value without a reference is unchanged.
	const bounded = tokens.some((token) => SUBSTITUTIONS.has(functionName(token) ?? ""));
	let output = "";
	let cursor = 0;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		const name = functionName(token);
		if (!token || name === undefined || !SUBSTITUTIONS.has(name)) continue;
		const { name: property, comma, close } = reference(tokens, index);
		const separator = tokens[comma];
		const end = tokens[close];
		if (!end) return null;
		let replacement: VariableValue | false;
		const head = topLevel(tokens, index + 1, separator ? comma : close);
		const attribute = name === "attr" ? attributeReference(tokens, head) : undefined;
		if (name === "env") replacement = environment(head, source);
		else if (attribute) replacement = attributeValue(attribute, source, spend, depth);
		// A reference without a custom property name is invalid at computed-value time.
		else replacement = name === "var" && property !== undefined && source.lookup(property);
		if (replacement === false) return undefined;
		// One engine resolves a custom property within the attribute that falls back on it.
		if (name === "var" && replacement && source.falling.length && source.ask("cycle"))
			replacement = undefined;
		if (replacement === undefined && separator) {
			// A fallback, like a declared value, excludes whitespace and comments
			// at either end.
			const fallback = trimmed(value.slice(separator.end, end.start));
			if (attribute) source.falling.push(attribute.name);
			replacement = substituted(fallback, source, spend, depth + 1);
			if (attribute) source.falling.pop();
		}
		// Without a type and a fallback, a missing attribute is an empty string.
		else if (replacement === undefined && attribute?.type === "") replacement = '""';
		if (replacement === undefined || replacement === null) return replacement;
		// Substitution inserts tokens, never joins an identifier to a following
		// parenthesis to manufacture a function (or to another token).
		output += `${value.slice(cursor, token.start)}/**/${replacement}/**/`;
		if (output.length > 4_096) return null;
		cursor = end.end;
		index = close;
	}
	output += value.slice(cursor);
	if (!bounded) return output;
	if (output.length > 4_096) return null;
	spend(output.length);
	boundedNesting(output, spend);
	return output;
}

function computedVariables(
	values: Declaration[],
	parent: Variables,
	scope: Scope,
	spend: (count: number) => void,
): Variables {
	const groups = new Map<string, Declaration[]>();
	const own = new Map<string, VariableValue>();
	for (const declaration of values) {
		spend(1);
		if (!declaration.property.startsWith("--")) continue;
		const group = groups.get(declaration.property) ?? [];
		group.push(declaration);
		groups.set(declaration.property, group);
	}
	if (!groups.size) return parent;
	const active: string[] = [];
	let tooLong = false;
	function compute(name: string): VariableValue {
		spend(1);
		if (own.has(name)) return own.get(name);
		const group = groups.get(name);
		if (!group) return variable(parent, name);
		const cycle = active.indexOf(name);
		if (cycle >= 0) {
			for (const member of active.slice(cycle)) own.set(member, undefined);
			return undefined;
		}
		if (active.length >= 8) {
			tooLong = true;
			return null;
		}
		active.push(name);
		let result: VariableValue;
		const declaration = cascaded(
			group,
			({ value }) => {
				if (value.length > 4_096) {
					result = null;
					return undefined;
				}
				spend(value.length);
				// Only the references substitution follows can form a cycle;
				// inherited values have already resolved theirs.
				result = substituted(value, { ...scope, lookup: compute }, spend);
				return typeof result === "string" ? result : undefined;
			},
			spend,
		);
		// A chain that is too long from an earlier property may be short from this one.
		if (tooLong && result === null && active.length > 1 && !own.has(name)) {
			active.pop();
			return null;
		}
		tooLong = false;
		if (!own.has(name)) {
			const keyword = defaulting(typeof result === "string" ? result : undefined);
			own.set(
				name,
				!declaration || keyword === "inherit" || keyword === "unset"
					? variable(parent, name)
					: keyword === "initial"
						? undefined
						: result,
			);
		}
		active.pop();
		return own.get(name);
	}
	for (const name of groups.keys()) compute(name);
	return { own, parent };
}

// The properties whose value the model checks again after substitution.
const CHECKED =
	/^(?:color|color-scheme|display|-webkit-text-fill-color|transform|(?:-webkit-)?background.*)$/;

// A declaration's value after substitution, in lower case, or undefined where it
// is invalid then and the property computes as unset. A value that is beyond the
// model and may apply refuses the body.
function resolved(
	{ property, value }: Declaration,
	source: Source,
	spend: (count: number) => void,
): string | undefined {
	const result = substituted(value, source, spend);
	if (result === null) throw new ContentError("STRUCTURE_LIMIT");
	if (result === undefined) return undefined;
	const text = asciiLower(result);
	const unread = unmodelled(property, text).length > 0;
	const checked = CHECKED.test(property);
	const late = deferred(value) && (checked || unread);
	const syntax = late ? syntaxOf(property, text) : "valid";
	const kept = syntax === "valid" || (syntax === "disputed" && source.ask("engine"));
	if (kept && unread) throw new ContentError("STRUCTURE_LIMIT");
	return kept || !checked ? text : undefined;
}

const MATH_FUNCTIONS = new Set(
	"calc -webkit-calc min max clamp round mod rem sin cos tan asin acos atan atan2 pow sqrt hypot log exp abs sign".split(
		" ",
	),
);

function computedInheritedValue({ property, value: declared, text }: Winner): string | undefined {
	if (text === undefined || unknownUnit(text)) return undefined;
	// An inherited property invalid after substitution computes as unset;
	// it neither resets its inherited value nor revives an earlier declaration.
	// Declared calculations were checked when parsed; substitution can form new ones.
	try {
		const checked = grammarValue(text);
		if (
			!matches(lexer.matchProperty(property, checked)) ||
			(deferred(declared) && !validCalculations(property, checked))
		)
			return undefined;
	} catch (error) {
		if (error instanceof ContentError) throw error;
		return undefined;
	}
	return text;
}

// CSS Values 4 math functions, read from component tokens: their syntax, their
// type and the range of values they can compute. Constant arithmetic only: no
// layout, viewport, environment or browser evaluation.
type Scalar = { number: number; unit: string };
type BaseType = "length" | "angle" | "time" | "frequency" | "resolution" | "percent";
type CalcType = { powers: ReadonlyMap<BaseType, number>; hint: BaseType | undefined };
type Quantity = { kind: "value"; number: number; unit: string };
type Calc =
	| Quantity
	| { kind: "call"; name: string; items: readonly (Calc | undefined)[]; strategy: string };
// The hull of the values a calculation can take, in the canonical unit of its
// type. An exact NaN has no other value; NaN computes as zero at the top level.
type Amount = { lo: number; hi: number; exact: boolean };
type Solved = { type: CalcType; amount: Amount; term: Scalar | undefined };
type Context = {
	numbers: boolean;
	lengths: boolean;
	angles?: boolean;
	// Outside a calculation, negative values are valid only in signed properties.
	signed: boolean;
	percent: Amount;
	font: Amount;
	// The size of an em, where more is known about it than about the font.
	em?: Amount;
};

// The pinned grammar's length units; current Chromium and WebKit accept each.
const LENGTH_UNITS = new Set(
	"cm mm q in pt pc px em rem ex rex cap rcap ch rch ic ric lh rlh vw svw lvw dvw vh svh lvh dvh vi svi lvi dvi vb svb lvb dvb vmin svmin lvmin dvmin vmax svmax lvmax dvmax cqw cqh cqi cqb cqmin cqmax".split(
		" ",
	),
);
// In font-size, these units and percentages resolve against the parent's size.
const PARENT_FONT_UNITS = new Set("em ex cap ch ic".split(" "));
const FIXED_UNITS = new Map<string, readonly [BaseType, number]>([
	["px", ["length", 1]],
	["cm", ["length", 96 / 2.54]],
	["mm", ["length", 96 / 25.4]],
	["q", ["length", 96 / 101.6]],
	["in", ["length", 96]],
	["pt", ["length", 4 / 3]],
	["pc", ["length", 16]],
	["deg", ["angle", 1]],
	["grad", ["angle", 0.9]],
	["rad", ["angle", 180 / Math.PI]],
	["turn", ["angle", 360]],
	["s", ["time", 1000]],
	["ms", ["time", 1]],
	["hz", ["frequency", 1]],
	["khz", ["frequency", 1000]],
	["dppx", ["resolution", 1]],
	["x", ["resolution", 1]],
	["dpi", ["resolution", 1 / 96]],
	["dpcm", ["resolution", 2.54 / 96]],
]);
const CONSTANTS = new Map([
	["e", Math.E],
	["pi", Math.PI],
	["infinity", Infinity],
	["-infinity", -Infinity],
	["nan", Number.NaN],
]);
// Functions a calculation may contain that this model does not evaluate.
const OPAQUE_FUNCTIONS = new Set(
	"var env attr inherit media-progress container-progress anchor anchor-size calc-size".split(" "),
);
const ARITY = new Map<string, readonly [number, number]>([
	["min", [1, Infinity]],
	["max", [1, Infinity]],
	["hypot", [1, Infinity]],
	["clamp", [3, 3]],
	["round", [1, 2]],
	["mod", [2, 2]],
	["rem", [2, 2]],
	["atan2", [2, 2]],
	["pow", [2, 2]],
	["log", [1, 2]],
]);
const ROUNDING = new Set("nearest up down to-zero".split(" "));
const SAMPLES: Readonly<Record<BaseType, string>> = {
	length: "1px",
	angle: "1deg",
	time: "1s",
	frequency: "1hz",
	resolution: "1dppx",
	percent: "1%",
};
const OPAQUE: Quantity = { kind: "value", number: Number.NaN, unit: "" };
const NUMBER_TYPE: CalcType = { powers: new Map(), hint: undefined };

const exactly = (value: number): Amount => ({ lo: value, hi: value, exact: true });
// A size this model does not know, such as a viewport or root font size.
const UNKNOWN: Amount = { lo: 0, hi: Infinity, exact: false };
const LENGTH: Context = {
	numbers: false,
	lengths: true,
	signed: false,
	percent: UNKNOWN,
	font: UNKNOWN,
};
const FONT_OF_ZERO: Context = { ...LENGTH, percent: exactly(0), font: exactly(0) };
const LINE_HEIGHT: Context = { ...LENGTH, numbers: true };
const OFFSET: Context = { ...LENGTH, signed: true };
// Opacity and scale factors: a number, or a percentage of one.
const FRACTION: Context = {
	numbers: true,
	lengths: false,
	signed: true,
	percent: exactly(0.01),
	font: UNKNOWN,
};

// The components of a colour, whose percentages keep their unit.
const COMPONENT: Context = { ...FRACTION, angles: true, percent: exactly(1) };
const LINE: Context = { ...LENGTH, percent: exactly(0.4), font: exactly(16) };

function between(lo: number, hi: number): Amount {
	return Number.isNaN(lo) || Number.isNaN(hi)
		? { lo: -Infinity, hi: Infinity, exact: false }
		: { lo, hi, exact: false };
}

const isNaNAmount = (amount: Amount): boolean => amount.exact && Number.isNaN(amount.lo);

function plus(a: Amount, b: Amount): Amount {
	if (a.exact && b.exact) return exactly(a.lo + b.lo);
	return isNaNAmount(a) || isNaNAmount(b) ? exactly(Number.NaN) : between(a.lo + b.lo, a.hi + b.hi);
}

function negated(a: Amount): Amount {
	return a.exact ? exactly(-a.lo) : between(-a.hi, -a.lo);
}

function times(a: Amount, b: Amount): Amount {
	if (a.exact && b.exact) return exactly(a.lo * b.lo);
	if (isNaNAmount(a) || isNaNAmount(b)) return exactly(Number.NaN);
	// A zero factor gives zero for every finite size.
	const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi].map((product) =>
		Number.isNaN(product) ? 0 : product,
	);
	return between(Math.min(...products), Math.max(...products));
}

function reciprocal(a: Amount): Amount {
	if (a.exact) return exactly(1 / a.lo);
	return a.lo > 0 || a.hi < 0 ? between(1 / a.hi, 1 / a.lo) : between(-Infinity, Infinity);
}

// min() and max() return NaN when any argument is NaN.
function extreme(amounts: readonly Amount[], pick: (a: number, b: number) => number): Amount {
	const lo = amounts.map((amount) => amount.lo).reduce((a, b) => pick(a, b));
	if (amounts.every((amount) => amount.exact)) return exactly(lo);
	if (amounts.some(isNaNAmount)) return exactly(Number.NaN);
	return between(
		lo,
		amounts.map((amount) => amount.hi).reduce((a, b) => pick(a, b)),
	);
}

function rounded(strategy: string, value: number, step: number): number {
	if (step === 0 || Number.isNaN(value) || Number.isNaN(step)) return Number.NaN;
	if (!Number.isFinite(value)) return Number.isFinite(step) ? value : Number.NaN;
	if (!Number.isFinite(step)) {
		if (strategy === "up" && value > 0) return Infinity;
		if (strategy === "down" && value < 0) return -Infinity;
		return value < 0 ? -0 : 0;
	}
	const size = Math.abs(step);
	const lower = Math.floor(value / size) * size;
	const upper = Math.ceil(value / size) * size;
	if (strategy === "up") return upper;
	if (strategy === "down") return lower;
	if (strategy === "to-zero") return Math.abs(lower) < Math.abs(upper) ? lower : upper;
	return value - lower < upper - value ? lower : upper;
}

function remainder(name: string, value: number, step: number): number {
	if (!Number.isFinite(value) || step === 0 || Number.isNaN(step)) return Number.NaN;
	if (!Number.isFinite(step)) return name === "mod" && value < 0 !== step < 0 ? Number.NaN : value;
	const result = value % step;
	return name === "mod" && result !== 0 && result < 0 !== step < 0 ? result + step : result;
}

function single(base: BaseType): CalcType {
	return { powers: new Map([[base, 1]]), hint: undefined };
}

function samePowers(a: CalcType, b: CalcType): boolean {
	return (
		a.powers.size === b.powers.size &&
		[...a.powers].every(([base, power]) => b.powers.get(base) === power)
	);
}

// A percentage resolved against another type joins that type.
function hinted(type: CalcType, hint: BaseType): CalcType {
	const powers = new Map(type.powers);
	const power = (powers.get(hint) ?? 0) + (powers.get("percent") ?? 0);
	powers.delete("percent");
	if (power) powers.set(hint, power);
	else powers.delete(hint);
	return { powers, hint };
}

// CSS Typed OM: add two types.
function added(a: CalcType, b: CalcType): CalcType | undefined {
	if (a.hint && b.hint && a.hint !== b.hint) return undefined;
	const left = b.hint && !a.hint ? hinted(a, b.hint) : a;
	const right = a.hint && !b.hint ? hinted(b, a.hint) : b;
	if (samePowers(left, right)) return { powers: left.powers, hint: left.hint ?? right.hint };
	const bases = new Set([...left.powers.keys(), ...right.powers.keys()]);
	if (!bases.has("percent") || bases.size < 2) return undefined;
	for (const hint of ["length", "angle", "time", "frequency", "resolution"] as const) {
		const [x, y] = [hinted(left, hint), hinted(right, hint)];
		if (samePowers(x, y)) return x;
	}
	return undefined;
}

// CSS Typed OM: multiply two types.
function multiplied(a: CalcType, b: CalcType): CalcType | undefined {
	if (a.hint && b.hint && a.hint !== b.hint) return undefined;
	const left = b.hint && !a.hint ? hinted(a, b.hint) : a;
	const right = a.hint && !b.hint ? hinted(b, a.hint) : b;
	const powers = new Map(left.powers);
	for (const [base, power] of right.powers) {
		const total = (powers.get(base) ?? 0) + power;
		if (total) powers.set(base, total);
		else powers.delete(base);
	}
	return { powers, hint: left.hint ?? right.hint };
}

// Comments are not component values: CSS never emits them as tokens.
function componentTokens(value: string): { tokens: Token[]; close: Map<number, number> } {
	const tokens = valueTokens(value).filter((token) => token.type !== tokenTypes.Comment);
	const close = new Map<number, number>();
	const open: number[] = [];
	for (const [index, { type }] of tokens.entries()) {
		const opener = open.at(-1);
		const closer = CLOSERS.get(type);
		if (OPENERS.has(type)) open.push(index);
		else if (closer && opener !== undefined && closer === OPENERS.get(tokens[opener]?.type ?? -1)) {
			close.set(opener, index);
			open.pop();
		}
	}
	return { tokens, close };
}

function quantity(token: Token): Quantity | undefined {
	if (token.type === tokenTypes.Number)
		return { kind: "value", number: Number(token.raw), unit: "" };
	if (token.type === tokenTypes.Percentage)
		return { kind: "value", number: Number(token.raw.slice(0, -1)), unit: "%" };
	if (token.type !== tokenTypes.Dimension) return undefined;
	const number = token.raw.match(NUMBER)?.[0] ?? "";
	const unit = asciiLower(ident.decode(token.raw.slice(number.length)));
	return number && (LENGTH_UNITS.has(unit) || FIXED_UNITS.has(unit))
		? { kind: "value", number: Number(number), unit }
		: undefined;
}

// Parses the math function at tokens[at]. Invalid syntax gives undefined; a
// function or keyword outside this model makes the calculation opaque. Inside
// another function, an identifier may be one of that function's keywords.
function calculation(
	tokens: readonly Token[],
	close: ReadonlyMap<number, number>,
	at: number,
	keywords: boolean,
): Calc | "opaque" | undefined {
	let opaque = false;
	const blank = (index: number): boolean => tokens[index]?.type === tokenTypes.WhiteSpace;
	const next = (index: number): number => (close.get(index) ?? index) + 1;
	function trim(start: number, finish: number): [number, number] {
		let [from, to] = [start, finish];
		while (from < to && blank(from)) from++;
		while (to > from && blank(to - 1)) to--;
		return [from, to];
	}
	function keyword(start: number, finish: number): string | undefined {
		const [from, to] = trim(start, finish);
		const token = tokens[from];
		return to - from === 1 && token?.type === tokenTypes.Ident
			? ident.decode(token.raw).toLowerCase()
			: undefined;
	}
	// Operands separated by top-level delimiters, as in a sum or a product.
	function chain(
		start: number,
		finish: number,
		operators: readonly [string, string],
		operand: (from: number, to: number) => Calc | undefined,
		spaced: boolean,
	): Calc | undefined {
		const [from, to] = trim(start, finish);
		const items: Calc[] = [];
		let first = from;
		let inverse = false;
		const take = (end: number): boolean => {
			const item = operand(first, end);
			const name = operators[0] === "+" ? "negate" : "invert";
			if (item) items.push(inverse ? { kind: "call", name, items: [item], strategy: "" } : item);
			return item !== undefined;
		};
		for (let index = from; index < to; index = next(index)) {
			const token = tokens[index];
			if (token?.type !== tokenTypes.Delim || !operators.includes(token.raw)) continue;
			// CSS requires whitespace on both sides of + and -.
			if ((spaced && (!blank(index - 1) || !blank(index + 1))) || !take(index)) return undefined;
			inverse = token.raw === operators[1];
			first = index + 1;
		}
		if (!take(to)) return undefined;
		const name = operators[0] === "+" ? "sum" : "product";
		return items.length === 1 ? items[0] : { kind: "call", name, items, strategy: "" };
	}
	const sum = (from: number, to: number): Calc | undefined =>
		chain(from, to, ["+", "-"], product, true);
	const product = (from: number, to: number): Calc | undefined =>
		chain(from, to, ["*", "/"], value, false);
	function value(start: number, finish: number): Calc | undefined {
		const [from, to] = trim(start, finish);
		const token = tokens[from];
		if (!token || from >= to || next(from) !== to) return undefined;
		if (OPENERS.has(token.type) && !close.has(from)) return undefined;
		if (token.type === tokenTypes.LeftParenthesis) return sum(from + 1, to - 1);
		if (token.type === tokenTypes.Function) return call(from);
		if (token.type !== tokenTypes.Ident) return quantity(token);
		const constant = CONSTANTS.get(ident.decode(token.raw).toLowerCase());
		if (constant !== undefined) return { kind: "value", number: constant, unit: "" };
		opaque ||= keywords;
		return keywords ? OPAQUE : undefined;
	}
	function call(at: number): Calc | undefined {
		const end = close.get(at);
		const name = functionName(tokens[at]);
		if (end === undefined || name === undefined) return undefined;
		if (name === "calc" || name === "-webkit-calc") return sum(at + 1, end);
		if (OPAQUE_FUNCTIONS.has(name)) {
			opaque = true;
			return OPAQUE;
		}
		if (!MATH_FUNCTIONS.has(name)) return undefined;
		const ranges: [number, number][] = [];
		let start = at + 1;
		for (let index = start; index < end; index = next(index))
			if (tokens[index]?.type === tokenTypes.Comma) {
				ranges.push([start, index]);
				start = index + 1;
			}
		ranges.push([start, end]);
		const first = ranges[0] && keyword(...ranges[0]);
		const strategy = name === "round" && first && ROUNDING.has(first) ? first : "";
		if (strategy) ranges.shift();
		const [least, most] = ARITY.get(name) ?? [1, 1];
		if (ranges.length < least || ranges.length > most) return undefined;
		const items: (Calc | undefined)[] = [];
		for (const [index, [from, to]] of ranges.entries()) {
			// clamp() accepts none for either bound.
			const none = name === "clamp" && index !== 1 && keyword(from, to) === "none";
			const item = none ? undefined : sum(from, to);
			if (!none && !item) return undefined;
			items.push(item);
		}
		return { kind: "call", name, items, strategy };
	}
	const result = call(at);
	return result && opaque ? "opaque" : result;
}

function unitSize(unit: string, context: Context): Amount {
	const fixed = FIXED_UNITS.get(unit)?.[1];
	if (fixed !== undefined) return exactly(fixed);
	if (!unit) return exactly(1);
	if (unit === "%") return context.percent;
	if (unit === "em" && context.em) return context.em;
	return PARENT_FONT_UNITS.has(unit) ? context.font : UNKNOWN;
}

function solve(node: Calc, context: Context): Solved | undefined {
	if (node.kind === "value") {
		const { number, unit } = node;
		const base = unit === "%" ? "percent" : (FIXED_UNITS.get(unit)?.[0] ?? (unit && "length"));
		return {
			type: base ? single(base) : NUMBER_TYPE,
			amount: times(exactly(number), unitSize(unit, context)),
			term: { number, unit },
		};
	}
	const solved: (Solved | undefined)[] = [];
	for (const item of node.items) {
		const result = item && solve(item, context);
		if (item && !result) return undefined;
		solved.push(result);
	}
	const items = solved.filter((item) => item !== undefined);
	const [a, b] = items;
	if (!a) return undefined;
	const types = items.map((item) => item.type);
	const amounts = items.map((item) => item.amount);
	const numbers = types.every((type) => type.powers.size === 0);
	const angle = samePowers(a.type, single("angle"));
	const consistent = types
		.slice(1)
		.reduce<CalcType | undefined>((type, next) => type && added(type, next), a.type);
	let type: CalcType | undefined = consistent;
	if (node.name === "product")
		type = types
			.slice(1)
			.reduce<CalcType | undefined>((left, right) => left && multiplied(left, right), a.type);
	else if (node.name === "invert")
		type = {
			powers: new Map([...a.type.powers].map(([base, power]) => [base, -power])),
			hint: a.type.hint,
		};
	else if (node.name === "sign") type = NUMBER_TYPE;
	else if (/^(?:sin|cos|tan)$/.test(node.name)) type = numbers || angle ? NUMBER_TYPE : undefined;
	else if (/^a(?:sin|cos|tan)$/.test(node.name)) type = numbers ? single("angle") : undefined;
	else if (node.name === "atan2") type = consistent && single("angle");
	else if (/^(?:pow|sqrt|exp|log)$/.test(node.name)) type = numbers ? NUMBER_TYPE : undefined;
	else if (node.name === "round" && !b) type = numbers ? NUMBER_TYPE : undefined;
	if (!type) return undefined;
	let amount: Amount;
	const [low, middle, high] = solved.map((item) => item?.amount);
	if (node.name === "sum") amount = amounts.reduce(plus);
	else if (node.name === "negate") amount = negated(a.amount);
	else if (node.name === "product") amount = amounts.reduce(times);
	else if (node.name === "invert") amount = reciprocal(a.amount);
	else if (node.name === "min" || node.name === "max")
		amount = extreme(amounts, node.name === "min" ? Math.min : Math.max);
	else if (node.name === "clamp") {
		amount = middle ?? a.amount;
		if (high) amount = extreme([amount, high], Math.min);
		if (low) amount = extreme([low, amount], Math.max);
	} else if (node.name === "abs")
		amount = a.amount.exact
			? exactly(Math.abs(a.amount.lo))
			: a.amount.lo >= 0
				? a.amount
				: a.amount.hi <= 0
					? negated(a.amount)
					: between(0, Math.max(-a.amount.lo, a.amount.hi));
	else if (node.name === "sign")
		amount = a.amount.exact
			? exactly(Math.sign(a.amount.lo))
			: between(Math.sign(a.amount.lo), Math.sign(a.amount.hi));
	else if (!amounts.every((item) => item.exact)) amount = between(-Infinity, Infinity);
	else {
		const [x = Number.NaN, y = Number.NaN] = amounts.map(({ lo }) => lo);
		const radians = angle ? (x * Math.PI) / 180 : x;
		const degrees = 180 / Math.PI;
		const results: Readonly<Record<string, () => number>> = {
			round: () => rounded(node.strategy || "nearest", x, b ? y : 1),
			mod: () => remainder("mod", x, y),
			rem: () => remainder("rem", x, y),
			hypot: () => amounts.reduce((total, { lo }) => Math.hypot(total, lo), 0),
			sin: () => Math.sin(radians),
			cos: () => Math.cos(radians),
			tan: () => Math.tan(radians),
			asin: () => Math.asin(x) * degrees,
			acos: () => Math.acos(x) * degrees,
			atan: () => Math.atan(x) * degrees,
			atan2: () => Math.atan2(x, y) * degrees,
			pow: () => x ** y,
			sqrt: () => Math.sqrt(x),
			exp: () => Math.exp(x),
			log: () => Math.log(x) / (b ? Math.log(y) : 1),
		};
		amount = exactly(results[node.name]?.() ?? Number.NaN);
	}
	// A single-unit result keeps its unit for the offset and transform rules.
	const unit = items[0]?.term?.unit;
	const uniform = unit !== undefined && items.every((item) => item.term?.unit === unit);
	const scaled = items.filter((item) => item.term?.unit);
	let term: Scalar | undefined;
	if (/^(?:sum|negate|min|max|clamp|abs)$/.test(node.name) && uniform) {
		// A unit's size is never negative, so these follow the unit's coefficients.
		const coefficients: (Calc | undefined)[] = solved.map(
			(item) => item?.term && { kind: "value", number: item.term.number, unit: "" },
		);
		const exact = unit ? solve({ ...node, items: coefficients }, context)?.amount : amount;
		term = exact?.exact ? { number: exact.lo, unit } : undefined;
	} else if (node.name === "product" && items.every((item) => item.term) && scaled.length <= 1)
		term = {
			number: items.reduce((total, item) => total * (item.term?.number ?? Number.NaN), 1),
			unit: scaled[0]?.term?.unit ?? "",
		};
	else if (node.name === "invert" && a.term?.unit === "")
		term = { number: 1 / a.term.number, unit: "" };
	// An exact coefficient also cancels a unit of unknown size, as in 1em - 1em.
	if (term) amount = times(exactly(term.number), unitSize(term.unit, context));
	return { type, amount, term };
}

// The pinned grammar accepts any balanced math function wherever a number,
// dimension or percentage may appear. Check each calculation's syntax and type,
// then match the value again with a sample of that type in its place.
function validCalculations(property: string, value: string): boolean {
	const { tokens, close } = componentTokens(value);
	const samples: { start: number; end: number; choices: string[] }[] = [];
	function walk(from: number, to: number, nested: boolean): boolean {
		for (let index = from; index < to; index = (close.get(index) ?? index) + 1) {
			const token = tokens[index];
			const name = functionName(token);
			// Neither engine supports this alias, which the pinned grammar accepts.
			if (!token || name === "-moz-calc") return false;
			const end = close.get(index);
			if (name && MATH_FUNCTIONS.has(name)) {
				const node = calculation(tokens, close, index, nested);
				if (node === "opaque") continue;
				const type = node && solve(node, LENGTH)?.type;
				const [base, ...others] = type ? [...type.powers] : [];
				if (!type || others.length || (base && base[1] !== 1)) return false;
				const sample = base ? SAMPLES[base[0]] : "1";
				const choices = type.hint && base && base[0] !== "percent" ? [sample, "1%"] : [sample];
				samples.push({ start: token.start, end: tokens[end ?? index]?.end ?? token.end, choices });
			} else if (end !== undefined && !walk(index + 1, end, nested || name !== undefined))
				return false;
		}
		return true;
	}
	if (!walk(0, tokens.length, false)) return false;
	if (!samples.length) return true;
	const variant = (choice: (choices: string[]) => string | undefined): string => {
		let output = "";
		let cursor = 0;
		for (const { start, end, choices } of samples) {
			output += `${value.slice(cursor, start)}/**/${choice(choices)}/**/`;
			cursor = end;
		}
		return output + value.slice(cursor);
	};
	return [variant((choices) => choices[0]), variant((choices) => choices.at(-1))].every((sample) =>
		matches(lexer.matchProperty(property, sample)),
	);
}

// The grammar and calculation checks accept these functions, but an engine
// drops a font, font size or line height that uses one.
const DROPPED_FUNCTIONS = new Set(
	"anchor anchor-size calc-size container-progress generic inherit media-progress".split(" "),
);
// The properties that can set the font size or the line height.
const FONT_PROPERTY = /^(?:all|font(?:-size)?|line-height)$/;
// The functions this model evaluates in a font value.
const FONT_FUNCTIONS = new Set([...MATH_FUNCTIONS, ...SUBSTITUTIONS]);

// Whether this model evaluates every function in a font value and the value rolls
// back no layer or rule. Browsers and the model can differ on what that restores.
function followed(value: string): boolean {
	return valueTokens(value).every((token) => {
		const name = functionName(token);
		return name === undefined
			? !/^revert-(?:layer|rule)$/i.test(token.raw)
			: FONT_FUNCTIONS.has(name);
	});
}

// Whether the engines keep a font value that the checks above accept. Both drop
// a negative size, line height or weight and an oblique angle beyond 90 degrees,
// but one compares the angle's number without converting its unit. An engine may
// also drop a number beyond single precision or a platform's own system font.
function fontSyntax(property: string, value: string): Syntax {
	// Substitution decides a deferred value.
	if (!FONT_PROPERTY.test(property) || deferred(value)) return "valid";
	const { tokens, close } = componentTokens(value);
	const words = tokens.filter(significant);
	const rollback = words.findIndex(
		({ type, raw }, index) =>
			type === tokenTypes.Ident &&
			asciiLower(ident.decode(raw)) === "revert-rule" &&
			(words[index + 1]?.type ?? tokenTypes.Comma) === tokenTypes.Comma,
	);
	// Before it, a word is either a size or part of the same family name.
	if (rollback > 0 && words[rollback - 1]?.type !== tokenTypes.Ident) return "dropped";
	let disputed =
		rollback > 0 ||
		/^-apple-system-/i.test(comparisonValue(value)) ||
		tokens.some((token) => DROPPED_FUNCTIONS.has(functionName(token) ?? ""));
	// A calculation clamps to its range, so only a literal can lie outside it.
	for (let index = 0; index < tokens.length; index = (close.get(index) ?? index) + 1) {
		const token = tokens[index];
		const literal = token && quantity(token);
		if (!literal) continue;
		const [type, degrees] = FIXED_UNITS.get(literal.unit) ?? [undefined, 1];
		const size = Math.abs(literal.number);
		if (type === "angle") {
			if (size > 90 && size * degrees > 90) return "dropped";
			disputed ||= size > 90 || size * degrees > 90;
		} else if (literal.number < 0) return "dropped";
		else disputed ||= Math.fround(size) === Infinity;
	}
	return disputed ? "disputed" : "valid";
}

// A single number, percentage or dimension, or a math function, in a property
// that accepts the given types.
function measure(value: string, context: Context): Solved | undefined {
	const { tokens, close } = componentTokens(value);
	let [from, to] = [0, tokens.length];
	while (from < to && tokens[from]?.type === tokenTypes.WhiteSpace) from++;
	while (to > from && tokens[to - 1]?.type === tokenTypes.WhiteSpace) to--;
	const token = tokens[from];
	if (!token) return undefined;
	let solved: Solved | undefined;
	if (to - from === 1 && token.type !== tokenTypes.Function) {
		const literal = quantity(token);
		if (!literal || (literal.number < 0 && !context.signed)) return undefined;
		// A literal zero is also a length.
		if (literal.number === 0 && !literal.unit && !context.numbers)
			return { type: single("length"), amount: exactly(0), term: { number: 0, unit: "" } };
		solved = solve(literal, context);
	} else if (close.get(from) === to - 1 && MATH_FUNCTIONS.has(functionName(token) ?? "")) {
		const node = calculation(tokens, close, from, false);
		solved = node && node !== "opaque" ? solve(node, context) : undefined;
	}
	const [base, ...others] = solved ? [...solved.type.powers] : [];
	if (!solved || others.length) return undefined;
	if (!base) return context.numbers ? solved : undefined;
	const fits =
		base[0] === "percent" ||
		(context.lengths && base[0] === "length") ||
		(context.angles && base[0] === "angle");
	return base[1] === 1 && fits ? solved : undefined;
}

// A component of a colour: a number, a percentage or an angle in degrees.
function component(text: string, refuse: () => void): Measure | undefined {
	const solved = measure(text, COMPONENT);
	// No component mixes a percentage with an angle.
	if (!solved || solved.type.hint) return undefined;
	if (!solved.amount.exact) refuse();
	const [base] = solved.type.powers.keys();
	return { value: solved.amount.lo, unit: !base ? "" : base === "angle" ? "deg" : "%" };
}

// How far an image of this size reaches. A line is at most a tenth of the box or
// 4px wide, at the usual size of an em.
function reach(size: string): Reach {
	if (/^(?:auto|cover|contain)$/.test(size)) return "all";
	const { amount, term } = measure(size, LINE) ?? {};
	if (!amount) return "part";
	if (!(amount.hi > 0)) return "none";
	if (term?.unit === "%" && term.number >= 100) return "all";
	return amount.hi <= 4 ? "line" : "part";
}

// Range checking clamps a calculation to the property's range, and a NaN
// computes as zero, so any value that cannot be positive computes as zero.
function nonPositive(value: string, context: Context): boolean {
	const amount = measure(value, context)?.amount;
	return amount !== undefined && (amount.exact ? !(amount.lo > 0) : amount.hi <= 0);
}

// The smallest size keyword is 9px at a browser's default settings.
const KEYWORD_SIZE = 9;
const ABSOLUTE_SIZE = /^(?:initial|medium|(?:xx?-)?(?:small|large)|xxx-large)$/;
const SYSTEM_FONT = /^(?:caption|icon|menu|message-box|small-caption|status-bar)$/;

// A lower bound in pixels on a font size, given one on the parent's size. It is
// zero for a size that this model cannot bound.
function leastSize(size: string, parent: number): number {
	const keyword = comparisonValue(size);
	if (/^(?:inherit|unset)$/.test(keyword)) return parent;
	if (/^(?:larger|smaller)$/.test(keyword)) return parent / 2;
	if (ABSOLUTE_SIZE.test(keyword) || SYSTEM_FONT.test(keyword)) return KEYWORD_SIZE;
	const percent = between(parent / 100, Infinity);
	const em = between(parent, Infinity);
	return Math.max(0, measure(size, { ...LENGTH, percent, em })?.amount.lo || 0);
}

function fontSize(value: string): string | undefined {
	const keyword = comparisonValue(value);
	if (/^(?:inherit|initial|unset)$/.test(keyword)) return keyword;
	try {
		const ast = parse(value, { context: "value", positions: true });
		if (ast.type !== "Value") return undefined;
		const match = lexer.matchProperty("font", ast);
		if (!matches(match)) return undefined;
		// The grammar distinguishes size from an oblique angle, weight, line
		// height or family name, including when the size itself is calc().
		for (const node of ast.children)
			if (match.isProperty(node, "font-size") && node.loc)
				return value.slice(node.loc.start.offset, node.loc.end.offset);
	} catch (error) {
		if (error instanceof ContentError) throw error;
		/* An unmodelled shorthand cannot prove that its text is hidden. */
	}
	return undefined;
}

// One zero factor flattens the text whatever else the list applies.
function zeroScale(value: string): boolean {
	return [...value.matchAll(/(?<![\w-])scale(x|y|3d)?\(([^()]*)\)/g)].some(
		([, axis, list = ""]) => {
			const parts = list
				.split(/[\s,]+/)
				.filter(Boolean)
				.map((part) => measure(part, FRACTION)?.term);
			const required = axis === "3d" ? 3 : axis ? 1 : undefined;
			if (
				(required && parts.length !== required) ||
				(!required && ![1, 2].includes(parts.length)) ||
				parts.some((part) => !part || (part.unit && part.unit !== "%"))
			)
				return false;
			return parts.slice(0, axis === "3d" ? 2 : parts.length).some((part) => part?.number === 0);
		},
	);
}

function beyondModel(): never {
	throw new ContentError("STRUCTURE_LIMIT");
}

const INLINE_DISPLAY =
	/^(?:initial|unset|ruby.*|(?:(?:flow|list-item) )*inline(?: (?:flow|ruby|list-item))*)$/;
const FILL = "-webkit-text-fill-color";
const COLORS = new Set(["color-scheme", "color", FILL, "opacity", ...BACKGROUND]);
const NOTHING: ReadonlyMap<string, string> = new Map();

export function colorScope(current: Color, dark: boolean): ColorScope {
	return {
		current,
		dark,
		measure: (text) => component(text, beyondModel),
		disputed: () => true,
		refuse: beyondModel,
	};
}

function isDark(scheme: string): boolean {
	const names = asciiLower(scheme).split(/[^\w-]+/);
	return names.includes("dark") && !names.includes("light");
}

function pageColors(dark: boolean): Colors {
	const current = systemColor("canvastext", dark) ?? BLACK;
	const backdrop = [dark ? "canvas" : "#ffffff"];
	return { dark, current, fill: undefined, backdrop, around: backdrop, share: 1, shade: [0, 0, 0] };
}

// The element's own box. Items, floats and positioned boxes are blocks inside
// whatever their display says.
function boxOf(
	chosen: ReadonlyMap<string, Winner>,
	inherited: Appearance,
	name: string,
): Pick<Appearance, "box" | "inside"> {
	const word = (key: string): string => comparisonValue(chosen.get(key)?.text ?? "unset");
	let display = chosen.has("display") ? word("display") : undefined;
	// A rule that may not match takes no box away.
	if (display === "contents" && chosen.get("display")?.uncertain.length) display = undefined;
	let box: Box = ATOMIC.has(name) ? "atomic" : BLOCK_LEVEL.has(name) ? "block" : "inline";
	let inside: Appearance["inside"] = name === "table" ? "table" : "flow";
	if (display === "inherit") ({ box, inside } = inherited);
	else if (display !== undefined) {
		if (display === "contents") box = "none";
		else if (INLINE_DISPLAY.test(display)) box = "inline";
		else box = /^table-|inline/.test(display) ? "atomic" : "block";
		inside = /flex|grid/.test(display) ? "items" : /\btable$/.test(display) ? "table" : "flow";
	}
	if (/^(?:table-)?caption$/.test(display ?? name)) box = "caption";
	if (box === "none") return { box, inside: inherited.inside };
	if (/^(?:absolute|fixed)$/.test(word("position"))) return { box: "loose", inside };
	const floating = /^(?:left|right|inline-(?:start|end))$/.test(word("float"));
	return { box: floating || inherited.inside === "items" ? "block" : box, inside };
}

// The colours around the element's text, and its own values of the properties
// that it does not hand down. A box that is not painted keeps what lies beneath.
function colorsOf(
	chosen: ReadonlyMap<string, Winner>,
	inherited: Appearance,
	{ root, unsure, darkPage, split }: Scope,
	box: Box,
	painted: boolean,
	spend: (count: number) => void,
): Pick<Appearance, "colors" | "own" | "beneath"> {
	let { dark, current, fill, backdrop, around, share, shade } = inherited.colors;
	const holdsBlocks = box !== "inline" && box !== "none";
	if (box === "caption" && inherited.inside === "table")
		backdrop = around = either(backdrop, inherited.beneath, spend);
	else if (holdsBlocks && backdrop !== around) {
		if (box === "block") backdrop = around;
		else if (box === "loose") backdrop = either(backdrop, around, spend);
		around = backdrop;
	}
	const beneath = box === "none" ? inherited.beneath : backdrop;
	if (![...COLORS].some((key) => chosen.has(key))) {
		const { colors } = inherited;
		const same = backdrop === colors.backdrop && around === colors.around;
		return { colors: same ? colors : { ...colors, backdrop, around }, own: NOTHING, beneath };
	}
	// An invalid substitution leaves an inherited property as "inherit" does.
	const given = (key: string): string | undefined => {
		const text = chosen.get(key)?.text;
		return /^(?:inherit|unset)$/.test(defaulting(text) ?? "") ? undefined : text;
	};
	const scheme = given("color-scheme");
	if (scheme !== undefined) {
		dark = /^(?:initial|normal)$/.test(comparisonValue(scheme)) ? darkPage : isDark(scheme);
		if (root) ({ current, backdrop, around } = pageColors(dark));
	}
	const color = given("color");
	if (color !== undefined)
		current =
			(defaulting(color)
				? systemColor("canvastext", dark)
				: readColor(color, colorScope(current, dark))) ?? current;
	const filled = given(FILL);
	if (filled !== undefined) fill = { value: filled, dark };
	const scope: BackgroundScope = { ...colorScope(current, dark), reach, spend };
	const own = new Map<string, string>();
	let shorthand: ReadonlyMap<string, string> | undefined;
	let text: string | undefined;
	let keyword: string | undefined;
	for (const key of ["opacity", ...BACKGROUND]) {
		const winner = chosen.get(key);
		let value = winner?.text;
		// A shorthand gives all its longhands one text.
		if (value !== text) keyword = defaulting(value);
		text = value;
		if (keyword) {
			value = keyword === "inherit" ? inherited.own.get(key) : undefined;
			spend(value?.length ?? 0);
		} else if (value !== undefined && winner?.property === "background") {
			shorthand ??= split(inPixels(value, scope));
			value = shorthand.get(key);
		} else if (value !== undefined && COLORED.test(key)) value = inPixels(value, scope);
		if (value !== undefined) own.set(key, value);
	}
	// An opacity that this model cannot bound counts as 1, and NaN as zero.
	const opacity = measure(own.get("opacity") ?? "1", FRACTION)?.amount.hi ?? 1;
	if (box !== "none" && !(opacity >= 1)) {
		const kept = Math.max(0, opacity || 0);
		const under = backdrop?.length === 1 ? componentsOf(backdrop[0]) : undefined;
		const add = (index: 0 | 1 | 2): number =>
			(shade?.[index] ?? 0) + share * (1 - kept) * (under?.[index] ?? 0);
		shade = shade && under && [add(0), add(1), add(2)];
		share *= kept;
	}
	if (box !== "none" && painted) backdrop = backdropOver(backdrop, own, scope);
	if (holdsBlocks) around = backdrop;
	else if (unsure && backdrop !== around) around = either(around, backdrop, spend);
	return { colors: { dark, current, fill, backdrop, around, share, shade }, own, beneath };
}

function appearance(
	values: Declaration[],
	inherited: Appearance,
	scope: Scope,
	spend: (count: number) => void,
	registered: boolean,
): Appearance {
	const variables = computedVariables(values, inherited.variables, scope, spend);
	const source: Source = { ...scope, lookup: (name) => variable(variables, name) };
	const chosen = winning(values, source, spend);
	let hidden = false;
	let visibilityHidden = inherited.visibilityHidden;
	const visibility = chosen.get("visibility");
	if (visibility) {
		const original = computedInheritedValue(visibility);
		const value = original === undefined ? undefined : comparisonValue(original);
		if (value !== undefined && !/^(?:inherit|unset)$/.test(value))
			visibilityHidden = /^(?:hidden|collapse)$/.test(value);
	}
	let { fontZero, fontLeast } = inherited;
	const font = chosen.get("font-size");
	if (font) {
		const value = computedInheritedValue(font);
		if (value !== undefined) {
			const size = font.property === "font" ? fontSize(value) : value;
			const compared = size === undefined ? undefined : comparisonValue(size);
			if (size !== undefined && compared !== undefined && !/^(?:inherit|unset)$/.test(compared))
				fontZero =
					(inherited.fontZero && /^(?:larger|smaller|math)$/.test(compared)) ||
					nonPositive(size, inherited.fontZero ? FONT_OF_ZERO : LENGTH);
			else if (size === undefined) fontZero = false;
			fontLeast = followed(value) ? leastSize(size ?? value, inherited.fontLeast) : 0;
			// An engine that drops the substituted value inherits the parent's size.
			if (deferred(font.value)) {
				const syntax = fontSyntax(font.property, value);
				if (syntax === "dropped") {
					fontZero = inherited.fontZero;
					fontLeast = inherited.fontLeast;
				} else if (syntax === "disputed") {
					fontZero ||= inherited.fontZero;
					fontLeast = Math.min(fontLeast, inherited.fontLeast);
				}
			}
		} else if (
			// An invalid substitution inherits the parent's size, but the pinned grammar
			// may reject a word or a function that browsers accept.
			valueTokens(font.text ?? "").some(
				({ type }) => type === tokenTypes.Ident || type === tokenTypes.Function,
			)
		)
			fontLeast = 0;
	}
	if (
		values.some(({ property }) => property === "all") ||
		// @property can give a variable another value than the declared one.
		(registered && font && deferred(font.value))
	)
		fontLeast = 0;
	for (const [key, { property, text: raw }] of chosen) {
		// A shorthand's own line height is not evidence that the text is hidden.
		if (raw === undefined || COLORS.has(key) || (key === "font" && property === "font")) continue;
		// A shorthand replaces a longhand only where the size is certainly at least 1px.
		if (key === "line-height" && fontLeast >= 1) continue;
		const value = comparisonValue(raw);
		const offset = /^(left|right|top|bottom|text-indent)$/.test(property)
			? measure(raw, OFFSET)?.term
			: undefined;
		if (
			(property === "display" && value === "none") ||
			(property === "content-visibility" && value === "hidden") ||
			(property === "mso-hide" && value === "all") ||
			(/^(?:max-)?(?:width|height)$/.test(property) && nonPositive(raw, LENGTH)) ||
			(property === "line-height" && nonPositive(raw, LINE_HEIGHT)) ||
			(property === "transform" && zeroScale(value)) ||
			(offset && /^(?:px|em|rem|vw|vh|%)$/.test(offset.unit) && offset.number <= -100) ||
			(/^clip(?:-path)?$/.test(property) &&
				!/\b(?:calc|var|env)\(/.test(value) &&
				// A shape is a function or a URL; a keyword alone clips nothing.
				valueTokens(value).some(({ type }) => OPENERS.has(type) || type === tokenTypes.Url))
		)
			hidden = true;
	}
	const { box, inside } = boxOf(chosen, inherited, scope.name);
	const { colors, own, beneath } = colorsOf(
		chosen,
		inherited,
		scope,
		box,
		!visibilityHidden,
		spend,
	);
	return {
		hidden: hidden || colors.share <= FAINT,
		visibilityHidden,
		fontZero,
		fontLeast,
		colors,
		own,
		box,
		inside,
		beneath,
		variables,
		answers: inherited.answers,
	};
}

export function readHtml(input: string, options: HygieneOptions = {}): ReadMessage {
	boundedText(input);
	hygieneLimits(options);
	const { root, elements, inertTextUnits } = boundedDom(input);
	const { branches, registered, unsure } = styles(root, elements);
	const page = elements.find(
		({ name, attribs }) =>
			name === "meta" &&
			asciiLower(attribs.name ?? "") === "color-scheme" &&
			syntaxOf("color-scheme", attribs.content ?? "") === "valid",
	);
	const darkPage = isDark(page?.attribs.content ?? "");
	const bodyLink = elements.find((element) => element.name === "body")?.attribs.link;
	let renderWork = 0;
	function spend(amount: number): void {
		renderWork += amount;
		if (renderWork > MAX_RENDER_WORK) throw new ContentError("STRUCTURE_LIMIT");
	}
	const splits = new Map<string, ReadonlyMap<string, string>>();
	function split(background: string): ReadonlyMap<string, string> {
		const known = splits.get(background) ?? longhands(background, spend);
		splits.set(background, known);
		return known;
	}
	// Each scenario includes the base and enclosing conditions, never unrelated
	// conditional blocks. Repeated blocks with the same condition share one branch.
	const scenarios = branches.map((branch) => {
		const active = branches.filter((candidate) =>
			candidate.conditions.every((condition) => branch.conditions.includes(condition)),
		);
		const layers = new Map<number, number>();
		const declarations = active
			.flatMap((candidate) => candidate.layers)
			.sort((a, b) => {
				spend(1);
				return a.order - b.order;
			});
		for (const declaration of declarations)
			for (const identity of declaration.path) {
				spend(1);
				if (!layers.has(identity)) layers.set(identity, layers.size + 1);
			}
		return { active, layers };
	});
	const output: string[] = [];
	const targets: LinkTarget[] = [];
	let hidden = inertTextUnits;
	let suspectedInstructions = instructionLike(input);
	let lineStart = true;
	// Whether the text's colour cannot be told from everything that may lie behind it.
	const verdicts = new WeakMap<Colors, boolean>();
	function unseen(colors: Colors): boolean {
		const known = verdicts.get(colors);
		if (known !== undefined) return known;
		const { current, fill, backdrop, share, shade } = colors;
		spend(8 * (backdrop?.length ?? 1) + (fill?.value.length ?? 0));
		const text = (fill && readColor(fill.value, colorScope(current, fill.dark))) ?? current;
		const verdict =
			text.alpha * share <= FAINT ||
			(backdrop?.every((pixel) => indistinct(text, pixel, share, shade)) ?? false);
		verdicts.set(colors, verdict);
		return verdict;
	}
	function textHidden(state: Appearance): boolean {
		return state.hidden || state.visibilityHidden || state.fontZero || unseen(state.colors);
	}
	function emit(value: string, quoted: boolean): void {
		for (const part of value.split(/(\n)/)) {
			if (!part) continue;
			if (part !== "\n" && lineStart && quoted) output.push("> ");
			output.push(part);
			lineStart = part === "\n";
		}
	}
	const variableIds = new WeakMap<Variables, number>();
	let variableCount = 0;
	function readingKey(state: Appearance): string {
		let id = variableIds.get(state.variables);
		if (id === undefined) {
			id = ++variableCount;
			variableIds.set(state.variables, id);
		}
		// The kind of box is left out: an unsure one counts with both backgrounds.
		return JSON.stringify([
			state.hidden,
			state.visibilityHidden,
			state.fontZero,
			state.colors,
			[...state.own],
			id,
			[...state.answers].sort(),
		]);
	}
	// Every reading of an element's uncertain matches and declarations, under
	// every reading of its parent. A scenario hides text that any reading hides.
	// The first question that a reading asks splits it for all the content below.
	function readings(
		values: Declaration[],
		{ name, attribs: attributes }: Element,
		parents: readonly Appearance[],
		intrinsicallyHidden: boolean,
	): Appearance[] {
		const groups = [...new Set(values.flatMap((value) => value.uncertain))];
		if (groups.length > MAX_UNCERTAIN) throw new ContentError("STRUCTURE_LIMIT");
		const result = new Map<string, Appearance>();
		for (const parent of parents)
			for (let mask = 0; mask < 2 ** groups.length; mask++) {
				const holds = new Set(groups.filter((_, bit) => (mask & (2 ** bit)) !== 0));
				const applied = groups.length
					? values.filter((value) => value.uncertain.every((group) => holds.has(group)))
					: values;
				const pending = [parent.answers];
				for (const answers of pending) {
					let open: string | undefined;
					const ask = (question: string): boolean => {
						const answer = answers.get(question);
						if (answer === undefined) open ??= question;
						return answer ?? false;
					};
					const state = appearance(
						applied,
						{ ...parent, answers },
						{
							attributes,
							root: name === "html",
							name,
							unsure,
							darkPage,
							split,
							ask,
							active: [],
							falling: [],
							cyclic: new Set(),
						},
						spend,
						registered,
					);
					if (open !== undefined) {
						for (const answer of [false, true]) pending.push(new Map(answers).set(open, answer));
						if (pending.length > 2 * MAX_READINGS) throw new ContentError("STRUCTURE_LIMIT");
						continue;
					}
					state.hidden ||= parent.hidden || intrinsicallyHidden;
					if (parents.length === 1 && !groups.length && pending.length === 1) return [state];
					spend(values.length + 1);
					const key = readingKey(state);
					// Readings alike in everything else share the lower font size bound.
					state.fontLeast = Math.min(state.fontLeast, result.get(key)?.fontLeast ?? Infinity);
					result.set(key, state);
				}
			}
		if (result.size > MAX_READINGS) throw new ContentError("STRUCTURE_LIMIT");
		return [...result.values()];
	}
	function render(node: ChildNode, inherited: Appearance[][], quoted: boolean): boolean {
		spend(inherited.reduce((total, scenario) => total + scenario.length, 0));
		if (isText(node)) {
			suspectedInstructions ||= instructionLike(node.data);
			if (inherited.every((scenario) => scenario.some(textHidden))) {
				hidden += node.data.length;
				return false;
			}
			const text = sourceText(node.data);
			emit(text, quoted);
			return text.replace(NONRENDERED_TEXT, "").trim().length > 0;
		}
		if (!isTag(node)) return false;
		const attributes = node.attribs;
		const presentational: Declaration[] = [];
		function presentation(property: string, value: string, userAgent = false): void {
			presentational.push({
				property,
				value,
				important: false,
				specificity: 0,
				order: -1,
				layer: [],
				inline: false,
				hint: true,
				userAgent,
				uncertain: [],
			});
		}
		function attribute(property: string, value: string): void {
			const parsed = legacyColor(value);
			if (parsed !== undefined) presentation(property, `#${parsed}`);
		}
		// Element defaults belong below every author declaration and hint. In
		// particular a link does not inherit a white parent's color by default.
		if (node.name === "a" && Object.hasOwn(attributes, "href")) {
			presentation("color", "-webkit-link", true);
			if (bodyLink) attribute("color", bodyLink);
		}
		if (node.name === "mark") {
			presentation("color", "#000000", true);
			presentation("background-color", "#ffff00", true);
		}
		if (node.name === "font" && attributes.color) attribute("color", attributes.color);
		if (
			attributes.bgcolor &&
			["body", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "col", "colgroup"].includes(
				node.name,
			)
		)
			attribute("background-color", attributes.bgcolor);
		if (/[^\t\n\f\r ]/.test(attributes.background ?? "") && BACKGROUND_ATTRIBUTE.test(node.name))
			presentation("background-image", "url(x)");
		if (node.name === "body" && attributes.text) attribute("color", attributes.text);
		const intrinsicallyHidden =
			NONCONTENT.has(node.name) ||
			Object.hasOwn(attributes, "hidden") ||
			attributes["aria-hidden"]?.trim().toLowerCase() === "true" ||
			(node.name === "dialog" && !Object.hasOwn(attributes, "open"));
		const states = scenarios.map((scenario, index) => {
			const values = [
				...presentational,
				...scenario.active
					.flatMap((branch) => branch.values.get(node) ?? [])
					.map((value) =>
						value.layer.length
							? {
									...value,
									layer: value.layer.map((identity) => {
										spend(1);
										const rank = scenario.layers.get(identity);
										if (rank === undefined) throw new ContentError("INVALID_INPUT");
										return rank;
									}),
								}
							: value,
					),
			];
			spend(values.reduce((total, value) => total + value.value.length + 1, 0));
			const parents = inherited[index];
			if (!parents) throw new ContentError("INVALID_INPUT");
			return readings(values, node, parents, intrinsicallyHidden);
		});
		const isHidden = states.every((scenario) => scenario.some((state) => state.hidden));
		const quote =
			quoted ||
			node.name === "blockquote" ||
			/(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote|moz-cite-prefix)(?:\s|$)/i.test(
				attributes.class ?? "",
			);
		if (!isHidden && BLOCKS.has(node.name) && node.name !== "br") emit("\n", quote);
		let visibleChild = false;
		for (const child of node.children) {
			const closedDetails =
				node.name === "details" &&
				!Object.hasOwn(attributes, "open") &&
				(!isTag(child) || child.name !== "summary");
			const childStates = closedDetails
				? states.map((scenario) => scenario.map((state) => ({ ...state, hidden: true })))
				: states;
			visibleChild = render(child, childStates, quote) || visibleChild;
		}
		if (!isHidden && node.name === "a" && attributes.href && visibleChild) {
			const target = linkTarget(attributes.href);
			emit(target ? ` ${placeholder(targets.push(target))}` : " ", quote);
		}
		if (!isHidden && BLOCKS.has(node.name)) emit("\n", quote);
		return visibleChild;
	}
	const initial = scenarios.map((): Appearance[] => [
		{
			hidden: false,
			visibilityHidden: false,
			fontZero: false,
			fontLeast: KEYWORD_SIZE,
			colors: pageColors(darkPage),
			own: NOTHING,
			box: "block",
			inside: "flow",
			beneath: undefined,
			variables: { own: new Map() },
			answers: new Map(),
		},
	]);
	for (const child of root.children) render(child, initial, false);
	return finishHygiene(output.join(""), options, { hidden, suspectedInstructions, targets });
}

export function cleanHtml(input: string, options: HygieneOptions = {}): HygieneResult {
	return readHtml(input, options).body;
}
