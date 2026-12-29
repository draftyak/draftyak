import { fork, type Lexer, type LexerMatchResult, type SyntaxConfig } from "css-tree";
import { ContentError } from "./limits.ts";

const LAYER =
	"<bg-image> || <bg-position> [ / <bg-size> ]? || <repeat-style> || <attachment> || <visual-box> || <bg-clip>";
// The pinned grammar for values whose colours are resolved, with the image and
// display forms that both engines take and without those that both drop. Only one
// engine takes a form whose type starts with "one-engine".
const GRAMMAR = {
	types: {
		color: "<hex-color> | <system-color> | inactivecaptiontext | currentcolor",
		"color-interpolation-method":
			"in [ <rectangular-color-space> | <polar-color-space> <hue-interpolation-method>? ]",
		image:
			"<url> | <gradient> | image( <color> ) | image-set( <image-set-option># ) | -webkit-image-set( <image-set-option># ) | -webkit-cross-fade( <image> , <image> , [ <number> | <percentage> ] ) | light-dark( <bg-image> , <bg-image> ) | <one-engine-image>",
		url: "url( <string> ) | <url-token>",
		"image-set-option": "[ <image> | <string> ] [ <resolution [0,∞]> || type( <string> ) ]?",
		"one-engine-image":
			"cross-fade( <image> , <image> , [ <number> | <percentage> ] ) | filter( <any-value> ) | -webkit-filter( <any-value> ) | paint( <any-value> ) | -webkit-canvas( <ident> ) | -webkit-named-image( <ident> ) | url( <string> integrity( <string> ) ) | -webkit-linear-gradient( <color-interpolation-method> , <color-stop-list> ) | -webkit-repeating-linear-gradient( <color-interpolation-method> , <color-stop-list> )",
		"radial-gradient-syntax":
			"[ [ [ circle || [ <radial-extent> | <length [0,∞]> ] | ellipse || [ <radial-extent> | <length-percentage [0,∞]>{2} ] | <radial-size> ]? [ at <position> ]? ] || <color-interpolation-method> ]? , <color-stop-list>",
		"-legacy-gradient":
			"<-webkit-gradient()> | -webkit-linear-gradient( <-legacy-linear-gradient-arguments> ) | -webkit-repeating-linear-gradient( <-legacy-linear-gradient-arguments> ) | -webkit-radial-gradient( <-legacy-radial-gradient-arguments> ) | -webkit-repeating-radial-gradient( <-legacy-radial-gradient-arguments> )",
		"-legacy-linear-gradient-arguments": "[ <angle> | <side-or-corner> ]? , <linear-color-stop>#",
		"-webkit-gradient-point":
			"[ left | center | right | <number> | <percentage> ] [ top | center | bottom | <number> | <percentage> ]",
		"-webkit-gradient-radius": "<number>",
		"bg-layer": LAYER,
		"final-bg-layer": `${LAYER} || <'background-color'>`,
		"bg-clip": "<visual-box> | border-area | text | <one-engine-clip>",
		"one-engine-clip": "-webkit-text",
		"one-engine-box": "border | padding | content | <one-engine-clip>",
		"display-outside": "block | inline",
		"-non-standard-display":
			"-webkit-box | -webkit-inline-box | -webkit-flex | -webkit-inline-flex",
	},
	properties: {
		"-webkit-background-clip": "[ <visual-box> | text | <one-engine-box> ]#",
		"-webkit-background-size": "<bg-size>#",
	},
} satisfies SyntaxConfig;

// The hub's own file has no css-tree data beside it. A pure call lets the bundler leave the
// grammar out there; only the parser's worker uses it. The calls of `remembered` are marked
// for the same reason.
export const lexer: Lexer = /* @__PURE__ */ (() => fork(GRAMMAR).lexer)();

export type Match = { syntax: { name: string } | null; match?: Match[]; token?: string };

// The matcher stops after 15,000 iterations and reports a mismatch, which proves
// nothing about the value.
export function matches(result: LexerMatchResult): boolean {
	if (result.iterations >= 15_000) throw new ContentError("STRUCTURE_LIMIT");
	return Boolean(result.matched);
}

// The outermost parts of a match with such a name.
export function named(node: Match | null | undefined, pattern: RegExp): Match[] {
	if (node?.syntax && pattern.test(node.syntax.name)) return [node];
	return node?.match?.flatMap((child) => named(child, pattern)) ?? [];
}

export const oneEngine = ({ matched }: LexerMatchResult): boolean =>
	named(matched, /^one-engine/).length > 0;
