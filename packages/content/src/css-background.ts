import { tokenTypes } from "css-tree";
import {
	type Color,
	type ColorScope,
	colorOf,
	commaSeparated,
	componentParts,
	interpolation,
	mixture,
	type Part,
	pixelDifference,
	pixelOver,
	stripped,
} from "./css-color.ts";
import { lexer, type Match, named } from "./css-grammar.ts";
import { ContentError } from "./limits.ts";

// How far a layer's image reaches along one axis: nowhere, only a line's width,
// part of the box or all of it.
export type Reach = "none" | "line" | "part" | "all";
// Every opaque pixel that may lie behind the text, as a hash or the name of a
// system colour; undefined where one is unknown.
export type Backdrop = readonly string[] | undefined;
export type BackgroundScope = ColorScope & {
	reach: (size: string) => Reach;
	spend: (count: number) => void;
};

const MAX_PIXELS = 64;
// No opaque text comes near two pixels that differ by more.
const FAR = 12;

function words(node: Match | undefined): string {
	return node?.match?.map(words).join(" ") ?? node?.token ?? "";
}

// What a background shorthand gives each longhand that this model follows.
export function longhands(
	shorthand: string,
	spend: (count: number) => void,
): ReadonlyMap<string, string> {
	const { matched, iterations } = lexer.matchProperty("background", shorthand);
	spend(iterations);
	const layers = named(matched, /bg-layer$/);
	const list = (pattern: RegExp, initial: string): string =>
		layers.map((layer) => words(named(layer, pattern).at(-1)) || initial).join();
	return new Map([
		["background-color", words(named(layers.at(-1), /^background-color$/)[0]) || "transparent"],
		["background-image", list(/^bg-image$/, "none")],
		["background-size", list(/^bg-size$/, "auto")],
		["background-repeat", list(/^repeat-style$/, "repeat")],
		["background-position", list(/^bg-position$/, "0% 0%")],
		// One box sets the origin and the clip; the second of two sets the clip.
		["background-clip", list(/^(?:visual-box|bg-clip)$/, "border-box")],
	]);
}

// Every colour in a gradient, with some of those it passes on the way round the
// hue circle.
function stops(lists: readonly Part[][], scope: ColorScope): Color[] {
	const found = (list: readonly Part[]): Color[] =>
		list.flatMap((part) => colorOf(part, scope) ?? found(part.parts));
	const colors = lists.flatMap(found);
	const [head = []] = lists;
	const at = head.findIndex(({ name }) => name === "in");
	const method = head[at + 3]?.name === "hue" && interpolation(head.slice(at, at + 4));
	return !method
		? colors
		: colors.flatMap((color, index) => {
				const next = colors[index + 1];
				return next
					? [color, ...[0.25, 0.5, 0.75].map((share) => mixture(method, color, next, share, scope))]
					: [color];
			});
}

// The colours that an image paints, or undefined for unknown pixels.
function imageColors(image: Part, scope: ColorScope): Color[] | undefined {
	const { type, name, text, parts } = image;
	const empty = text.startsWith("url(") && /^(?:""|'')?$/.test(stripped(text.slice(4, -1)));
	if (empty || (type === tokenTypes.Ident && name === "none")) return [];
	const lists = commaSeparated(parts);
	if (name === "light-dark") {
		const [chosen] = lists[scope.dark ? 1 : 0] ?? [];
		return chosen && imageColors(chosen, scope);
	}
	return name === "image" || name.endsWith("-gradient") ? stops(lists, scope) : undefined;
}

// Two pixels far apart stand for any number, since opaque text comes near only
// one of them. A layer above them brings them closer, so take the two that lie
// farthest from each other, as nearly as two passes find them.
function fewer(pixels: readonly string[], spend: (count: number) => void): string[] {
	const farthest = (from: string): string => {
		let [found, most] = [from, 0];
		for (const pixel of pixels) {
			spend(10);
			const difference = pixelDifference(from, pixel);
			if (difference > most) [found, most] = [pixel, difference];
		}
		return found;
	};
	const one = farthest(pixels.find((pixel) => pixel.startsWith("#")) ?? "");
	const other = farthest(one);
	if (pixelDifference(one, other) <= FAR) throw new ContentError("STRUCTURE_LIMIT");
	return [one, other];
}

// What may lie behind a box that lies on one backdrop or on the other.
export function either(one: Backdrop, other: Backdrop, spend: (count: number) => void): Backdrop {
	if (!one || !other) return undefined;
	const pixels = [...new Set([...one, ...other])];
	return pixels.length > MAX_PIXELS ? fewer(pixels, spend) : pixels;
}

// Puts each possible colour of a layer on each possible pixel beneath it.
function layered(
	beneath: Backdrop,
	colors: readonly Color[] | undefined,
	covers: boolean,
	spend: (count: number) => void,
): Backdrop {
	if (!colors || (!beneath && !covers)) return undefined;
	if (!colors.length) return beneath;
	const pixels = new Set(covers ? [] : beneath);
	for (const under of beneath ?? [undefined])
		for (const color of colors) {
			spend(4);
			const pixel = pixelOver(color, under);
			if (pixel === undefined) return undefined;
			if (pixels.add(pixel).size > MAX_PIXELS) return fewer([...pixels], spend);
		}
	return [...pixels];
}

// What an element's background, given by its longhands, leaves behind the text.
export function backdropOver(
	beneath: Backdrop,
	values: ReadonlyMap<string, string>,
	scope: BackgroundScope,
): Backdrop {
	const layers = (property: string, initial: string): Part[][] =>
		commaSeparated(componentParts(values.get(property) ?? initial));
	const images = layers("background-image", "none");
	const sizes = layers("background-size", "auto");
	const repeats = layers("background-repeat", "repeat");
	const positions = layers("background-position", "0% 0%");
	const clips = layers("background-clip", "border-box");
	const of = (lists: Part[][], index: number): Part[] => lists[index % lists.length] ?? [];
	// A layer clipped to the text or to the border lies behind no text.
	const behind = (index: number): boolean =>
		!of(clips, index).some(({ name }) => /^(?:-webkit-)?text$|^border-area$/.test(name));
	const [color] = componentParts(values.get("background-color") ?? "transparent");
	let backdrop = beneath;
	if (behind(images.length - 1))
		backdrop = layered(backdrop, color ? stops([[color]], scope) : [], true, scope.spend);
	for (const [index, [image]] of [...images.entries()].reverse()) {
		if (!image) continue;
		scope.spend(image.parts.length);
		if (!behind(index)) continue;
		const [width, height] = of(sizes, index);
		const [first, second = first] = of(repeats, index).map(({ name }) => name);
		// A length moves an image that does not repeat off a part of the box.
		const moved = of(positions, index).some(
			({ type, text }) =>
				type !== tokenTypes.Ident &&
				type !== tokenTypes.Percentage &&
				Number.parseFloat(text) !== 0,
		);
		const axes = [width, height].map((size, axis) => {
			const own = size ? scope.reach(size.text) : "all";
			const way = axis ? second : first;
			const repeated =
				way === (axis ? "repeat-y" : "repeat-x") || /^(?:repeat|round)$/.test(way ?? "");
			if (own !== "none" && repeated) return "all";
			return (moved && own === "all") || (way === "space" && own === "line") ? "part" : own;
		});
		if (axes.includes("none") || axes.includes("line")) continue;
		const covers = axes.every((reach) => reach === "all");
		backdrop = layered(backdrop, imageColors(image, scope), covers, scope.spend);
	}
	return backdrop;
}
