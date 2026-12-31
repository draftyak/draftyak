// Apart from pairing.ts, which needs Node, so that a page can use them too.
type PointRanges = readonly (readonly [number, number])[];
const frozenRanges = (ranges: PointRanges): PointRanges =>
	Object.freeze(ranges.map(([first, last]) => Object.freeze([first, last] as const)));
// Controls, separators, interlinear annotation and Unicode 17's default-ignorable code points
// other than the joiners and variation selectors: what would hide or reorder a shown name.
export const DISPLAY_NAME_HIDDEN_RANGES: PointRanges = frozenRanges([
	[0x00, 0x1f],
	[0x7f, 0x9f],
	[0xad, 0xad],
	[0x34f, 0x34f],
	[0x61c, 0x61c],
	[0x115f, 0x1160],
	[0x17b4, 0x17b5],
	[0x180e, 0x180e],
	[0x200b, 0x200b],
	[0x200e, 0x200f],
	[0x2028, 0x202e],
	[0x2060, 0x206f],
	[0x3164, 0x3164],
	[0xfeff, 0xfeff],
	[0xffa0, 0xffa0],
	[0xfff0, 0xfffb],
	[0x1bca0, 0x1bca3],
	[0x1d173, 0x1d17a],
	[0xe0000, 0xe00ff],
	[0xe01f0, 0xe0fff],
]);
// The white space left, and the braille blank: never first or last.
export const DISPLAY_NAME_BLANK_RANGES: PointRanges = frozenRanges([
	[0x20, 0x20],
	[0xa0, 0xa0],
	[0x1680, 0x1680],
	[0x2000, 0x200a],
	[0x202f, 0x202f],
	[0x205f, 0x205f],
	[0x2800, 0x2800],
	[0x3000, 0x3000],
]);
// The joiners and variation selectors, which emoji and some scripts need, show nothing alone.
export const DISPLAY_NAME_JOINER_RANGES: PointRanges = frozenRanges([
	[0x180b, 0x180d],
	[0x180f, 0x180f],
	[0x200c, 0x200d],
	[0xfe00, 0xfe0f],
	[0xe0100, 0xe01ef],
]);
