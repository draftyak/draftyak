import { isBeginning, LETTER, MARK, partsOf } from "./search.ts";

// A text is shorter than this. The names and addresses of a large mailing can be longer.
const MAX_SCAN = 100_000;
const BEFORE = 60;
const MATCH = 120;
const AFTER = 160;
const CUT = "…";
/** How long each part of a place can be, with the mark for more. */
export const PLACE_BEFORE: number = BEFORE + CUT.length;
export const PLACE_MATCH: number = MATCH + CUT.length;
export const PLACE_AFTER: number = AFTER + CUT.length;

export interface SearchedTexts {
	readonly subject: string;
	/** One name and address in each line. */
	readonly addresses: string;
	readonly text: string;
}
/** Text of a mail around the first word that a search found in it. Three dots stand for more. */
export interface SearchPlace {
	readonly field: "text" | "people" | "subject";
	readonly before: string;
	readonly match: string;
	readonly after: string;
}

/** The index finds a letter with any mark, so each plain letter stands for all of these. */
const VARIANTS = new Map<string, string>();
for (const [first, last] of [
	[0xc0, 0x233],
	[0x1e00, 0x1ef9],
] as const)
	for (let code = first; code <= last; code++) {
		const letter = String.fromCodePoint(code);
		const plain = letter.normalize("NFD").charAt(0).toLowerCase();
		if (/^[a-z]$/.test(plain)) VARIANTS.set(plain, `${VARIANTS.get(plain) ?? plain}${letter}`);
	}
const isMark = new RegExp(`^[${MARK}]$`, "u");

function letterPattern(letter: string): string {
	if (isMark.test(letter)) return "";
	const plain = letter.normalize("NFD").charAt(0).toLowerCase();
	return `[${VARIANTS.get(plain) ?? letter}][${MARK}]*`;
}

// What stands between two parts begins with a character that can't belong to the first of them.
const BETWEEN = `[^${LETTER}${MARK}][^${LETTER}]*`;

/** Finds words the way the index does: whole, in any case, with or without marks. */
function wordsPattern(words: readonly string[]): RegExp {
	const patterns = words.map((word, index) => {
		const open = index === words.length - 1 && isBeginning(word);
		const parts = partsOf(word).map((part) => [...part].map(letterPattern).join(""));
		return `${parts.join(BETWEEN)}${open ? "" : `(?![${LETTER}${MARK}])`}`;
	});
	return new RegExp(`(?<![${LETTER}${MARK}])(?:${patterns.join("|")})`, "iu");
}

/** One line without half a character at its ends. */
function cut(text: string, from: number, to: number): string {
	return [...text.slice(Math.max(from, 0), to)]
		.filter((character) => character.isWellFormed())
		.join("")
		.replace(/\s+/gu, " ");
}

/** Null when no word stands in what is looked at. */
export function placeFinder(
	words: readonly string[],
): (texts: SearchedTexts) => SearchPlace | null {
	const pattern = wordsPattern(words);
	return ({ subject, addresses, text }) => {
		for (const [field, value] of [
			["text", text.slice(0, MAX_SCAN)],
			["people", addresses.slice(0, MAX_SCAN)],
			["subject", subject],
		] as const) {
			const found = pattern.exec(value);
			if (found === null) continue;
			const start = found.index;
			const end = start + found[0].length;
			// The other lines of the addresses belong to other people.
			const first = field === "people" ? value.lastIndexOf("\n", start) + 1 : 0;
			const next = field === "people" ? value.indexOf("\n", end) : -1;
			const last = next === -1 ? value.length : next;
			const [from, to] = [Math.max(start - BEFORE, first), Math.min(end + AFTER, last)];
			return Object.freeze({
				field,
				before: `${from > first ? CUT : ""}${cut(value, from, start).trimStart()}`,
				match: `${cut(value, start, Math.min(end, start + MATCH))}${end > start + MATCH ? CUT : ""}`,
				after: `${cut(value, end, to).trimEnd()}${to < last ? CUT : ""}`,
			});
		}
		return null;
	};
}
