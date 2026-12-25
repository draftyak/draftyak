import { ident, tokenize, tokenTypes } from "css-tree";

export type Triple = readonly [number, number, number];
// What a colour paints: sRGB components from 0 to 1, which may lie outside that
// range, or the name of a system colour that browsers paint differently.
export type Color = {
	paint: Triple | string;
	alpha: number;
	// A component is "none", which mixing takes from the other colour.
	missing?: boolean;
};
// A number, or a percentage or an angle in degrees with that unit.
export type Measure = { value: number; unit: "" | "%" | "deg" };
export type ColorScope = {
	// The element's own colour, which currentcolor names.
	current: Color;
	dark: boolean;
	// Computes one component; undefined where the engines reject it.
	measure: (text: string) => Measure | undefined;
	// Whether to follow the one engine that takes a form.
	disputed: () => boolean;
	// Refuses a colour that the engines take and this reader cannot evaluate. It
	// returns where only the syntax matters.
	refuse: () => void;
};
export type Part = {
	type: number;
	start: number;
	end: number;
	text: string;
	// The decoded name of an identifier or a function in lower case.
	name: string;
	// The contents of a function or a block.
	parts: Part[];
};

const CLOSER = new Map<number | undefined, number>([
	[tokenTypes.Function, tokenTypes.RightParenthesis],
	[tokenTypes.LeftParenthesis, tokenTypes.RightParenthesis],
	[tokenTypes.LeftSquareBracket, tokenTypes.RightSquareBracket],
	[tokenTypes.LeftCurlyBracket, tokenTypes.RightCurlyBracket],
]);

// CSS names and keywords ignore ASCII case only; other letters keep theirs.
export function asciiLower(value: string): string {
	return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

// Leaves out CSS white space at both ends in linear time, which a pattern that
// ends in a repeat does not.
export function stripped(value: string): string {
	const blank = (index: number): boolean => "\t\n\f\r ".includes(value[index] ?? "x");
	let start = 0;
	let end = value.length;
	while (blank(start)) start++;
	while (end > start && blank(end - 1)) end--;
	return value.slice(start, end);
}

// Keeps the results for up to 131,072 characters of text, since a mail repeats
// the same few styles.
export function remembered<Result>(compute: (text: string) => Result): (text: string) => Result {
	const results = new Map<string, Result>();
	let kept = 0;
	return (text) => {
		const known = results.get(text);
		if (known !== undefined) return known;
		const result = compute(text);
		if (text.length > 8_192) return result;
		kept += text.length + 64;
		if (kept > 131_072) {
			results.clear();
			kept = text.length + 64;
		}
		results.set(text, result);
		return result;
	};
}

// A value's components without whitespace and comments, each block with its own.
type Components = (value: string) => readonly Part[];
export const componentParts: Components = /* @__PURE__ */ remembered((value) => {
	const result: Part[] = [];
	const open: Part[] = [];
	tokenize(value, (type, start, end) => {
		const block = open.at(-1);
		if (block && type === CLOSER.get(block.type)) {
			block.end = end;
			block.text = value.slice(block.start, end);
			open.pop();
		} else if (type !== tokenTypes.WhiteSpace && type !== tokenTypes.Comment) {
			const text = value.slice(start, end);
			const name = asciiLower(
				ident.decode(type === tokenTypes.Function ? text.slice(0, -1) : text),
			);
			const part: Part = { type, start, end, text, name, parts: [] };
			(block?.parts ?? result).push(part);
			if (CLOSER.has(type)) open.push(part);
		}
	});
	return result;
});

export function commaSeparated(list: readonly Part[]): Part[][] {
	const result: Part[][] = [[]];
	for (const part of list)
		if (part.type === tokenTypes.Comma) result.push([]);
		else result.at(-1)?.push(part);
	return result;
}

// The value with each part that the callback replaces, outermost first.
export function rewritten(value: string, replace: (part: Part) => string | undefined): string {
	let output = "";
	let cursor = 0;
	function visit(list: readonly Part[]): void {
		for (const part of list) {
			const text = replace(part);
			if (text === undefined) visit(part.parts);
			else {
				output += `${value.slice(cursor, part.start)}/**/${text}/**/`;
				cursor = part.end;
			}
		}
	}
	visit(componentParts(value));
	return output + value.slice(cursor);
}

// The named colours of CSS Color 4, section 6.1.
// https://www.w3.org/TR/2026/CRD-css-color-4-20261009/#named-colors
export const NAMED: ReadonlyMap<string, string> = new Map(
	`aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc
bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a
burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50
cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan
008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b
darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000
darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey
2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969
dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia
ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000
greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082
ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon
fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2
lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a
lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899
lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta
ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple
9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise
48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin
ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange
ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise
afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum
dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f
royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell
fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey
708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8
tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow
ffff00 yellowgreen 9acd32`
		.split(/\s+/)
		.flatMap((name, index, list) => (index % 2 ? [] : [[name, list[index + 1] ?? ""] as const])),
);

// What the system colours paint in a light and in a dark scheme, with the names
// that CSS Color 4 Appendix A deprecates. A colour that Chromium 156 and WebKit 27
// paint differently keeps a name.
const SYSTEM: ReadonlyMap<string, readonly [string, string]> = new Map(
	`canvastext,captiontext,fieldtext,infotext,menutext,windowtext 000000 ffffff
canvas,activecaption,appworkspace,background,inactivecaption,infobackground,menu,scrollbar,window ffffff canvas
field ffffff field
highlighttext ffffff ffffff
mark ffff00 ffff00
marktext 000000 000000
-webkit-link 0000ee 9e9eff
-webkit-activelink ff0000 ff9e9e
linktext linktext 9e9eff
visitedtext visitedtext d0adf0
buttontext buttontext ffffff
buttonborder,activeborder,inactiveborder,threeddarkshadow buttonborder ffffff
threedhighlight,threedlightshadow,threedshadow,windowframe buttonborder ffffff
buttonface,buttonhighlight,buttonshadow,threedface buttonface buttonface
accentcolor,accentcolortext,activetext,graytext,highlight,inactivecaptiontext
selecteditem,selecteditemtext`
		.split("\n")
		.flatMap((line) => {
			const [names = "", light, dark] = line.split(" ");
			return names.split(",").map((name) => [name, [light ?? name, dark ?? name]] as const);
		}),
);

type Matrix = readonly [Triple, Triple, Triple];
type Point = readonly [number, number];
// From a component to its linear value, and back.
type Curve = readonly [(value: number) => number, (value: number) => number];
type Space = {
	// The keywords of its components; "h" is a hue.
	channels: string;
	// What 100% of each component is.
	whole: Triple;
	toSrgb: (values: Triple) => Triple;
	fromSrgb: (values: Triple) => Triple;
};

const within = (value: number, low: number, high: number): number =>
	Math.min(high, Math.max(low, value));

function each(values: Triple, map: (value: number, index: number) => number): Triple {
	return [map(values[0], 0), map(values[1], 1), map(values[2], 2)];
}

function applied(matrix: Matrix, [x, y, z]: Triple): Triple {
	const row = ([a, b, c]: Triple): number => a * x + b * y + c * z;
	return [row(matrix[0]), row(matrix[1]), row(matrix[2])];
}

function transposed([a, b, c]: Matrix): Matrix {
	return [
		[a[0], b[0], c[0]],
		[a[1], b[1], c[1]],
		[a[2], b[2], c[2]],
	];
}

function product(a: Matrix, b: Matrix): Matrix {
	const [x, y, z] = transposed(b);
	return transposed([applied(a, x), applied(a, y), applied(a, z)]);
}

function inverse(matrix: Matrix): Matrix {
	const [a, b, c] = matrix;
	const cross = (p: Triple, q: Triple): Triple => [
		p[1] * q[2] - p[2] * q[1],
		p[2] * q[0] - p[0] * q[2],
		p[0] * q[1] - p[1] * q[0],
	];
	const columns: Matrix = [cross(b, c), cross(c, a), cross(a, b)];
	const determinant = applied([a, b, c], columns[0])[0];
	const scaled = (column: Triple): Triple => each(column, (value) => value / determinant);
	return transposed([scaled(columns[0]), scaled(columns[1]), scaled(columns[2])]);
}

const D50: Point = [0.3457, 0.3585];
const D65: Point = [0.3127, 0.329];
const BRADFORD: Matrix = [
	[0.8951, 0.2664, -0.1614],
	[-0.7502, 1.7135, 0.0367],
	[0.0389, -0.0685, 1.0296],
];

const tristimulus = ([x, y]: Point): Triple => [x / y, 1, (1 - x - y) / y];

const diagonal = ([a, b, c]: Triple): Matrix => [
	[a, 0, 0],
	[0, b, 0],
	[0, 0, c],
];

// The matrix from linear components with these primaries to CIE XYZ under D65.
function primaries(red: Point, green: Point, blue: Point, white: Point = D65): Matrix {
	const matrix = transposed([tristimulus(red), tristimulus(green), tristimulus(blue)]);
	const scale = applied(inverse(matrix), tristimulus(white));
	const xyz = product(matrix, diagonal(scale));
	return white === D50 ? product(adaptation(), xyz) : xyz;
}

// From XYZ under D50 to XYZ under D65.
function adaptation(): Matrix {
	const [from, to] = [applied(BRADFORD, tristimulus(D50)), applied(BRADFORD, tristimulus(D65))];
	const ratio = each(to, (value, index) => value / (from[index] ?? 1));
	return product(inverse(BRADFORD), product(diagonal(ratio), BRADFORD));
}

const SRGB: Matrix = primaries([0.64, 0.33], [0.3, 0.6], [0.15, 0.06]);
const FROM_XYZ: Matrix = inverse(SRGB);

// A transfer function continues below zero with the opposite sign.
const signed =
	(curve: (value: number) => number) =>
	(value: number): number =>
		Math.sign(value) * curve(Math.abs(value));
const power = (exponent: number): Curve => [
	signed((value) => value ** exponent),
	signed((value) => value ** (1 / exponent)),
];
const LINEAR: Curve = [(value) => value, (value) => value];
const SRGB_CURVE: Curve = [
	signed((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)),
	signed((value) => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055)),
];
const PROPHOTO_CURVE: Curve = [
	signed((value) => (value < 1 / 32 ? value / 16 : value ** 1.8)),
	signed((value) => (value < 1 / 512 ? value * 16 : value ** (1 / 1.8))),
];
const REC2020_CURVE: Curve = [
	signed((value) =>
		value < 0.0812429 ? value / 4.5 : ((value + 0.0992968) / 1.0992968) ** (1 / 0.45),
	),
	signed((value) => (value < 0.018054 ? value * 4.5 : 1.0992968 * value ** 0.45 - 0.0992968)),
];

// A space whose linear components the matrix takes to XYZ under D65.
function matrixSpace(channels: string, toXyz: Matrix, [linear, coded]: Curve = LINEAR): Space {
	const matrix = product(FROM_XYZ, toXyz);
	const back = inverse(matrix);
	return {
		channels,
		whole: [1, 1, 1],
		toSrgb: (values) => each(applied(matrix, each(values, linear)), SRGB_CURVE[1]),
		fromSrgb: (values) => each(applied(back, each(values, SRGB_CURVE[0])), coded),
	};
}

const IDENTITY: Matrix = diagonal([1, 1, 1]);
const XYZ: Space = matrixSpace("xyz", IDENTITY);
const XYZ_D50: Space = matrixSpace("xyz", adaptation());
const WHITE: Triple = tristimulus(D50);
const LMS: Matrix = [
	[0.819022437996703, 0.3619062600528904, -0.1288737815209879],
	[0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
	[0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];
const OKLAB_LMS: Matrix = [
	[0.210454268309314, 0.7936177747023054, -0.0040720430116193],
	[1.9779985324311684, -2.4285922420485799, 0.450593709617411],
	[0.0259040424655478, 0.7827717124575296, -0.8086757549230774],
];
const [FROM_LMS, FROM_OKLAB] = [inverse(LMS), inverse(OKLAB_LMS)];

const LAB: Space = {
	channels: "lab",
	whole: [100, 125, 125],
	toSrgb: ([l, a, b]) => {
		const y = (within(l, 0, 100) + 16) / 116;
		return XYZ_D50.toSrgb(
			each([y + a / 500, y, y - b / 200], (value, index) => {
				const cube = value > 6 / 29 ? value ** 3 : (value - 4 / 29) * (108 / 841);
				return cube * (WHITE[index] ?? 1);
			}),
		);
	},
	fromSrgb: (values) => {
		const [x, y, z] = each(XYZ_D50.fromSrgb(values), (value, index) => {
			const ratio = value / (WHITE[index] ?? 1);
			return ratio > (6 / 29) ** 3 ? Math.cbrt(ratio) : ratio * (841 / 108) + 4 / 29;
		});
		return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
	},
};
const OKLAB: Space = {
	channels: "lab",
	whole: [1, 0.4, 0.4],
	toSrgb: ([l, a, b]) => {
		const roots = applied(FROM_OKLAB, [within(l, 0, 1), a, b]);
		return XYZ.toSrgb(
			applied(
				FROM_LMS,
				each(roots, (value) => value ** 3),
			),
		);
	},
	fromSrgb: (values) => applied(OKLAB_LMS, each(applied(LMS, XYZ.fromSrgb(values)), Math.cbrt)),
};

const RADIANS = Math.PI / 180;
const angle = (x: number, y: number): number => (Math.atan2(y, x) / RADIANS + 360) % 360;

function polar({ whole, toSrgb, fromSrgb }: Space, chroma: number): Space {
	return {
		channels: "lch",
		whole: [whole[0], chroma, 360],
		toSrgb: ([l, c, h]) => {
			const radius = Math.max(0, c);
			return toSrgb([l, radius * Math.cos(h * RADIANS), radius * Math.sin(h * RADIANS)]);
		},
		fromSrgb: (values) => {
			const [l, a, b] = fromSrgb(values);
			return [l, Math.hypot(a, b), angle(a, b)];
		},
	};
}

function hslToSrgb([h, s, l]: Triple): Triple {
	const light = l / 100;
	const reach = (Math.max(0, s) / 100) * Math.min(light, 1 - light);
	return each([0, 8, 4], (offset) => {
		const position = (((offset + h / 30) % 12) + 12) % 12;
		return light - reach * Math.max(-1, Math.min(position - 3, 9 - position, 1));
	});
}

function srgbHue([red, green, blue]: Triple): number {
	const most = Math.max(red, green, blue);
	const range = most - Math.min(red, green, blue);
	if (range < 1e-5) return 0;
	if (most === red) return 60 * ((green - blue) / range + (green < blue ? 6 : 0));
	return 60 * (most === green ? (blue - red) / range + 2 : (red - green) / range + 4);
}

const HSL: Space = {
	channels: "hsl",
	whole: [360, 100, 100],
	toSrgb: hslToSrgb,
	fromSrgb: (values) => {
		const [most, least] = [Math.max(...values), Math.min(...values)];
		const light = (most + least) / 2;
		const reach = Math.min(light, 1 - light);
		const saturation = most - least < 1e-5 || !reach ? 0 : (most - light) / reach;
		// Colours far outside sRGB give a negative saturation of the opposite hue.
		const hue = srgbHue(values) + (saturation < 0 ? 180 : 0);
		return [hue % 360, Math.abs(saturation) * 100, light * 100];
	},
};
const HWB: Space = {
	channels: "hwb",
	whole: [360, 100, 100],
	toSrgb: ([h, w, b]) => {
		const [white, black] = [w / 100, b / 100];
		const total = white + black;
		return each(hslToSrgb([h, 100, 50]), (value) =>
			total >= 1 ? white / total : value * (1 - total) + white,
		);
	},
	fromSrgb: (values) => [
		srgbHue(values),
		100 * Math.min(...values),
		100 - 100 * Math.max(...values),
	],
};
const RGB: Space = {
	channels: "rgb",
	whole: [255, 255, 255],
	toSrgb: (values) => each(values, (value) => value / 255),
	fromSrgb: (values) => each(values, (value) => value * 255),
};
// The spaces of color() and of color-mix(), which has the others as well.
const PREDEFINED: ReadonlyMap<string, Space> = new Map([
	["srgb", { ...RGB, whole: [1, 1, 1], toSrgb: (values) => values, fromSrgb: (values) => values }],
	["srgb-linear", matrixSpace("rgb", SRGB)],
	[
		"display-p3",
		matrixSpace("rgb", primaries([0.68, 0.32], [0.265, 0.69], [0.15, 0.06]), SRGB_CURVE),
	],
	["display-p3-linear", matrixSpace("rgb", primaries([0.68, 0.32], [0.265, 0.69], [0.15, 0.06]))],
	[
		"a98-rgb",
		matrixSpace("rgb", primaries([0.64, 0.33], [0.21, 0.71], [0.15, 0.06]), power(563 / 256)),
	],
	[
		"prophoto-rgb",
		matrixSpace(
			"rgb",
			primaries([0.734699, 0.265301], [0.159597, 0.840403], [0.036598, 0.000105], D50),
			PROPHOTO_CURVE,
		),
	],
	[
		"rec2020",
		matrixSpace("rgb", primaries([0.708, 0.292], [0.17, 0.797], [0.131, 0.046]), REC2020_CURVE),
	],
	["xyz", XYZ],
	["xyz-d65", XYZ],
	["xyz-d50", XYZ_D50],
]);
const FUNCTIONS: ReadonlyMap<string, Space> = new Map([
	["rgb", RGB],
	["rgba", RGB],
	["hsl", HSL],
	["hsla", HSL],
	["hwb", HWB],
	["lab", LAB],
	["lch", polar(LAB, 150)],
	["oklab", OKLAB],
	["oklch", polar(OKLAB, 0.4)],
]);

const word = (part: Part | undefined): string | undefined =>
	part?.type === tokenTypes.Ident ? part.name : undefined;

function hexColor(digits: string): Color {
	const width = digits.length < 6 ? 1 : 2;
	const [red = 0, green = 0, blue = 0, alpha = 1] = Array.from(
		{ length: digits.length / width },
		(_, index) =>
			Number.parseInt(digits.slice(index * width, (index + 1) * width).repeat(3 - width), 16) / 255,
	);
	return { paint: [red, green, blue], alpha };
}

export function systemColor(name: string, dark: boolean): Color | undefined {
	const pixels = SYSTEM.get(name)?.[dark ? 1 : 0];
	if (pixels === undefined) return undefined;
	return /^[\da-f]{6}$/.test(pixels) ? hexColor(pixels) : { paint: pixels, alpha: 1 };
}

// The components of a colour that enters a calculation.
function numeric({ paint }: Color, scope: ColorScope): Triple {
	if (typeof paint !== "string") return paint;
	scope.refuse();
	return [0, 0, 0];
}

// Whether a colour in a space with a hue has too little chroma to show one.
function grey({ channels, whole }: Space, values: Triple): boolean {
	const chroma = channels === "hwb" ? 100 - values[1] - values[2] : values[1];
	return chroma < whole[1] * 1.5e-4;
}

// Three components and perhaps a fourth after a slash, or the older form with
// commas, which rgb() and hsl() alone have.
function fieldsOf(items: readonly Part[], commas: boolean): Part[] | undefined {
	const mark = (index: number): boolean => (commas ? index % 2 === 1 : index === 3);
	return (commas ? [5, 7] : [3, 5]).includes(items.length) &&
		items.every(({ text }, index) => mark(index) === (text === (commas ? "," : "/")))
		? items.filter((_, index) => !mark(index))
		: undefined;
}

// rgb(), lab(), color() and the like, also with the channels of another colour.
function componentColor({ name, parts }: Part, scope: ColorScope): Color | undefined {
	const items = [...parts];
	let origin: Color | undefined;
	if (word(items[0]) === "from") {
		origin = items[1] && colorOf(items[1], scope);
		if (!origin) return undefined;
		items.splice(0, 2);
	}
	const space = name === "color" ? PREDEFINED.get(word(items.shift()) ?? "") : FUNCTIONS.get(name);
	const commas = !origin && /^(?:rgb|hsl)a?$/.test(name) && items[1]?.type === tokenTypes.Comma;
	const fields = fieldsOf(items, commas);
	if (!space || !fields) return undefined;
	const source = origin && space.fromSrgb(numeric(origin, scope));
	const channels = new Map<string | undefined, number>();
	if (origin) channels.set("alpha", origin.alpha);
	for (const [index, value] of source?.entries() ?? []) channels.set(space.channels[index], value);
	const units: string[] = [];
	const values: number[] = [];
	let sourceHue = false;
	for (const [index, field] of fields.entries()) {
		const hue = space.channels[index] === "h";
		if (word(field) === "none" && !commas) {
			units.push("none");
			values.push(0);
			continue;
		}
		const text = !origin
			? field.text
			: rewritten(field.text, (part) => {
					sourceHue ||= hue && word(part) === "h";
					return channels.get(word(part))?.toString();
				});
		const measured = scope.measure(text);
		if (!measured || measured.unit === (hue ? "%" : "deg")) return undefined;
		const { value, unit } = measured;
		units.push(unit);
		const amount = unit === "%" ? (value * (space.whole[index] ?? 1)) / 100 : value;
		values.push(!amount || (hue && !Number.isFinite(amount)) ? 0 : within(amount, -1e9, 1e9));
	}
	if (
		commas &&
		units.slice(space === RGB ? 0 : 1, 3).some((unit) => unit !== (space === RGB ? units[0] : "%"))
	)
		return undefined;
	const [first = 0, second = 0, third = 0, alpha = origin?.alpha ?? 1] = values;
	const components: Triple = [first, second, third];
	// Engines disagree about a missing hue and about the hue of a grey.
	const unclear = units[2] === "none" || (sourceHue && source && grey(space, source));
	if (space.channels === "lch" && unclear && !grey(space, components)) scope.refuse();
	const paint = space.toSrgb(components);
	return {
		paint:
			origin || !/^(?:rgb|hsl|hwb)/.test(name)
				? paint
				: each(paint, (value) => Math.round(within(value, 0, 1) * 255) / 255),
		alpha: within(alpha, 0, 1),
		missing: units.includes("none"),
	};
}

type Method = { space: Space; arc: (difference: number) => number };
const DEFAULT_METHOD: Method = { space: OKLAB, arc: (way) => way };
// Which way round the hue circle a mixture goes.
const ARCS: ReadonlyMap<string, Method["arc"]> = new Map([
	["shorter", (way) => (way > 180 ? way - 360 : way < -180 ? way + 360 : way)],
	[
		"longer",
		(way) => (way > 0 && way < 180 ? way - 360 : way > -180 && way <= 0 ? way + 360 : way),
	],
	["increasing", (way) => (way < 0 ? way + 360 : way)],
	["decreasing", (way) => (way > 0 ? way - 360 : way)],
]);

// The method that "in oklch longer hue" names, at the start of a list.
export function interpolation(list: readonly Part[]): Method | undefined {
	const [, name = "", way = "shorter", hue, ...rest] = list.map((part) => word(part) ?? "");
	const space =
		PREDEFINED.get(name) ??
		(/^(?:rgb|hsl)a?$/.test(name) && name !== "hsl" ? undefined : FUNCTIONS.get(name));
	const arc = ARCS.get(way);
	const named = list.length === 2 || (hue === "hue" && space?.channels.includes("h"));
	return space && arc && named && !rest.length ? { space, arc } : undefined;
}

export function mixture(
	{ space, arc }: Method,
	a: Color,
	b: Color,
	share: number,
	scope: ColorScope,
): Color {
	if (a.missing || b.missing) scope.refuse();
	const from = space.fromSrgb(numeric(a, scope));
	const to = space.fromSrgb(numeric(b, scope));
	const alpha = a.alpha + (b.alpha - a.alpha) * share;
	const at = space.channels.indexOf("h");
	const values = each(from, (value, index) => {
		const other = to[index] ?? 0;
		if (index !== at)
			return alpha && (value * a.alpha * (1 - share) + other * b.alpha * share) / alpha;
		// A grey takes the hue of the other colour.
		const [start, end] = [grey(space, from) ? other : value, grey(space, to) ? value : other];
		return start + arc(end - start) * share;
	});
	return { paint: space.toSrgb(values), alpha };
}

function mixedColor({ parts }: Part, scope: ColorScope): Color | undefined {
	const lists = commaSeparated(parts);
	const method = word(lists[0]?.[0]) === "in" ? interpolation(lists.shift() ?? []) : DEFAULT_METHOD;
	// One engine also takes a single colour or more than two.
	if (!method || !lists.length || (lists.length !== 2 && !scope.disputed())) return undefined;
	const items: { color: Color; share: number | undefined }[] = [];
	for (const list of lists) {
		const [first, second] = list.map((part) => colorOf(part, scope));
		const color = first ?? second;
		const other = list[first ? 1 : 0];
		const measured = other && scope.measure(other.text);
		const share = measured?.unit === "%" ? measured.value || 0 : undefined;
		const literal = other?.type === tokenTypes.Percentage;
		if (!color || list.length > 2 || (other && share === undefined)) return undefined;
		if (literal && share !== within(share ?? 0, 0, 100)) return undefined;
		items.push({ color, share: share && within(share, 0, 100) });
	}
	const given = items.reduce((total, { share }) => total + (share ?? 0), 0);
	const open = items.filter(({ share }) => share === undefined).length;
	let total = 0;
	let result: Color | undefined;
	for (const { color, share = Math.max(0, 100 - given) / open } of items) {
		total += share;
		result = result ? mixture(method, result, color, total && share / total, scope) : color;
	}
	return result && { ...result, alpha: total && result.alpha * Math.min(1, total / 100) };
}

function schemeColor({ parts }: Part, scope: ColorScope): Color | undefined {
	const [light, dark, ...rest] = commaSeparated(parts).map(([part, ...others]) =>
		part && !others.length ? colorOf(part, scope) : undefined,
	);
	return light && dark && !rest.length ? (scope.dark ? dark : light) : undefined;
}

// Black or white, whichever has the higher contrast ratio.
function contrastColor({ parts: [part, ...rest] }: Part, scope: ColorScope): Color | undefined {
	const color = part && !rest.length ? colorOf(part, scope) : undefined;
	if (!color) return undefined;
	const [, luminance] = XYZ.fromSrgb(numeric(color, scope));
	return hexColor((luminance + 0.05) ** 2 > 1.05 * 0.05 ? "000" : "fff");
}

function alphaColor({ parts }: Part, scope: ColorScope): Color | undefined {
	const [from, source, slash, field, ...rest] = parts;
	const color = source && colorOf(source, scope);
	if (word(from) !== "from" || !color || slash?.text !== "/" || !field || rest.length)
		return undefined;
	if (word(field) === "none") return { ...color, alpha: 0, missing: true };
	const alpha = String(color.alpha);
	const measured = scope.measure(
		rewritten(field.text, (part) => (word(part) === "alpha" ? alpha : undefined)),
	);
	if (!measured || measured.unit === "deg") return undefined;
	const amount = measured.unit === "%" ? measured.value / 100 : measured.value;
	return { ...color, alpha: within(amount || 0, 0, 1) };
}

const READERS: ReadonlyMap<string, typeof componentColor> = new Map([
	["color-mix", mixedColor],
	["light-dark", schemeColor],
	["contrast-color", contrastColor],
	["alpha", alphaColor],
]);

export function colorOf(part: Part, scope: ColorScope): Color | undefined {
	const { type, name } = part;
	if (type === tokenTypes.Function) return (READERS.get(name) ?? componentColor)(part, scope);
	if (type === tokenTypes.Hash)
		return /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/.test(name)
			? hexColor(name.slice(1))
			: undefined;
	if (type !== tokenTypes.Ident) return undefined;
	if (name === "currentcolor") return scope.current;
	const digits = name === "transparent" ? "0000" : NAMED.get(name);
	return digits ? hexColor(digits) : systemColor(name, scope.dark);
}

export function readColor(value: string, scope: ColorScope): Color | undefined {
	const [part, ...rest] = componentParts(value);
	return part && !rest.length ? colorOf(part, scope) : undefined;
}

// CIEDE2000, the difference that an eye sees between two colours in CIE Lab:
// Sharma, Wu and Dalal, https://doi.org/10.1002/col.20070
export function colorDifference([l1, a1, b1]: Triple, [l2, a2, b2]: Triple): number {
	const saturation = (chroma: number): number => Math.sqrt(chroma ** 7 / (chroma ** 7 + 25 ** 7));
	const stretch = 1.5 - saturation((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2) / 2;
	const [c1, c2] = [Math.hypot(a1 * stretch, b1), Math.hypot(a2 * stretch, b2)];
	const [h1, h2] = [angle(a1 * stretch, b1), angle(a2 * stretch, b2)];
	const turn = c1 * c2 ? (ARCS.get("shorter")?.(h2 - h1) ?? 0) : 0;
	const hue = c1 * c2 ? (h1 + turn / 2 + 360) % 360 : h1 + h2;
	const [light, chroma] = [(l1 + l2) / 2 - 50, (c1 + c2) / 2];
	const cosine = (degrees: number): number => Math.cos(degrees * RADIANS);
	const weight =
		1 -
		0.17 * cosine(hue - 30) +
		0.24 * cosine(2 * hue) +
		0.32 * cosine(3 * hue + 6) -
		0.2 * cosine(4 * hue - 63);
	const dl = (l2 - l1) / (1 + (0.015 * light ** 2) / Math.sqrt(20 + light ** 2));
	const dc = (c2 - c1) / (1 + 0.045 * chroma);
	const dh =
		(2 * Math.sqrt(c1 * c2) * Math.sin((turn / 2) * RADIANS)) / (1 + 0.015 * chroma * weight);
	const rotation =
		-2 * saturation(chroma) * Math.sin(60 * Math.exp(-(((hue - 275) / 25) ** 2)) * RADIANS);
	return Math.sqrt(dl ** 2 + dc ** 2 + dh ** 2 + rotation * dc * dh);
}

function digits(paint: Triple): string {
	return each(paint, (value) => Math.round(within(value, 0, 1) * 255) + 256)
		.map((value) => value.toString(16).slice(1))
		.join("");
}

// The colour as a hash with its alpha or as the name of a system colour.
export function colorText({ paint, alpha }: Color): string {
	return typeof paint === "string"
		? paint
		: `#${digits(paint)}${digits([alpha, 0, 0]).slice(0, 2)}`;
}

// The components of an opaque pixel, unless it is a system colour.
export function componentsOf(pixel: string | undefined): Triple | undefined {
	const paint = pixel?.startsWith("#") ? hexColor(pixel.slice(1)).paint : undefined;
	return typeof paint === "string" ? undefined : paint;
}

// The difference between two pixels, or zero where one is a system colour.
export function pixelDifference(...pair: [string, string]): number {
	const [one, other] = pair.map((pixel) => {
		const paint = componentsOf(pixel);
		return paint && LAB.fromSrgb(paint);
	});
	return one && other ? colorDifference(one, other) : 0;
}

function blended(under: Triple, { paint, alpha }: Color): Triple {
	return each(
		under,
		(value, index) => value + (within(Number(paint[index]), 0, 1) - value) * alpha,
	);
}

// The pixel that the colour leaves on another one, or undefined where it depends
// on an unknown pixel.
export function pixelOver(color: Color, beneath: string | undefined): string | undefined {
	if (!color.alpha) return beneath;
	if (typeof color.paint === "string") return color.paint;
	const under = color.alpha < 1 ? componentsOf(beneath) : color.paint;
	return under && `#${digits(blended(under, color))}`;
}

// Whether an eye cannot tell text in the colour from the pixel behind it. The
// groups around both keep a share of each pixel and add a shade to it.
export function indistinct(
	text: Color,
	pixel: string,
	share: number,
	shade: Triple | undefined,
): boolean {
	const under = componentsOf(pixel);
	if (!under || typeof text.paint === "string") return pixel === text.paint;
	const added = shade ?? each(under, (value) => value * (1 - share));
	const [text1, under1] = [blended(under, text), under].map((color) =>
		LAB.fromSrgb(each(color, (value, index) => value * share + (added[index] ?? 0))),
	);
	return text1 !== undefined && under1 !== undefined && colorDifference(text1, under1) < 3;
}
