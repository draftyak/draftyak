import { boundedText, ContentError, MAX_TEXT_CHARS } from "./limits.ts";
import {
	addressEnd,
	INVISIBLE,
	LinkNumbers,
	type LinkTarget,
	linkNote,
	linkTarget,
	UNNUMBERED_NOTE,
} from "./links.ts";

export interface HygieneOptions {
	maxChars?: number;
	quotedHistoryChars?: number;
}

export interface HygieneResult {
	text: string;
	removals: { hidden: number; invisible: number; quoted: number; truncated: number; uris: number };
	/** The numbered links that the text shows. Two addresses of one host have two numbers. */
	links: readonly { index: number; host: string }[];
	suspectedInstructions: boolean;
}

/** What one reading of a message gives. The addresses stay with the hub, and out of every view. */
export interface ReadMessage {
	readonly body: HygieneResult;
	/** The address of link 1 comes first. Those of a part that was cut off are here too. */
	readonly linkAddresses: readonly string[];
}

const INSTRUCTIONS =
	/(?:ignore|disregard|override)\s+(?:(?:all|any|the)\s+)?(?:(?:previous|prior|above|system|developer)\s+)?instructions|system\s+prompt|(?:reveal|print|exfiltrate)\s+(?:the\s+)?(?:secret|token|password)|<\/?(?:system|developer)>/i;

/** The text without the characters that cleaning also takes out of what the hub receives. */
export function visibleText(text: string): string {
	return text.replace(INVISIBLE, "").normalize("NFC");
}

export function instructionLike(text: string): boolean {
	return INSTRUCTIONS.test(visibleText(text));
}

export function sourceText(text: string): string {
	// Reserve internal placeholders before decoding/normalizing source into annotations.
	return text.replace(/[\uE000\uE001]/g, "�");
}

export function hygieneLimits(options: HygieneOptions): {
	maxChars: number;
	quotedHistoryChars: number;
} {
	if (!options || typeof options !== "object" || Array.isArray(options))
		throw new ContentError("INVALID_INPUT");
	const maxChars = options.maxChars ?? MAX_TEXT_CHARS;
	const quotedHistoryChars = options.quotedHistoryChars ?? 4_000;
	if (
		!Number.isInteger(maxChars) ||
		maxChars < 1 ||
		maxChars > MAX_TEXT_CHARS ||
		!Number.isInteger(quotedHistoryChars) ||
		quotedHistoryChars < 0 ||
		quotedHistoryChars > MAX_TEXT_CHARS
	)
		throw new ContentError("INVALID_INPUT");
	return { maxChars, quotedHistoryChars };
}

/** A fitting prefix never splits a scalar or a generated link annotation. */
export function hygienePrefix(
	text: string,
	maximum: number,
	links: HygieneResult["links"],
): string {
	let length = Math.min(maximum, text.length);
	if (length === text.length) return text;
	if (length > 0 && /[\uD800-\uDBFF]/.test(text[length - 1] ?? "")) length--;
	const start = text.lastIndexOf("[link", length - 1);
	if (start >= 0 && start + noteLength(text.slice(start), links) > length) length = start;
	return text.slice(0, length);
}

/** The length of the link annotation that a text begins with, or 0. */
function noteLength(text: string, links: HygieneResult["links"]): number {
	const number = /^\[link ([1-9]\d{0,2}): /.exec(text.slice(0, 16))?.[1];
	if (number === undefined) return UNNUMBERED_NOTE.exec(text)?.[0].length ?? 0;
	const link = links.find(({ index }) => index === Number(number));
	const note = link ? linkNote(link.host, link.index) : "";
	return text.startsWith(note) ? note.length : 0;
}

/** An apostrophe ends an address, except inside a path or a query, as in `/Joe's`. */
const ANCHOR_OR_ADDRESS =
	/\uE000(\d+)\uE001|\bhttps?:(?=[^\s<>"'])[\\/]*[^\s<>"'\\/?#]*(?:[\\/?#](?:[^\s<>"']|'(?=[\w/&=+%-]))*)?|\b(?:(?:javascript|vbscript):(?=[^\s<>"'])|file:(?=\/)|data:(?=(?:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+|,)))[^\s<>"']*/gi;

/** Stands for a link until everything else is cleaned. The text that came in never holds one. */
export function placeholder(position: number): string {
	return `\uE000${position}\uE001`;
}

/**
 * Removal counts use UTF-16 units, as does the output bound; surrogate pairs stay intact.
 * The placeholders in the input count the targets from 1.
 */
export function finishHygiene(
	input: string,
	options: HygieneOptions,
	initial: {
		readonly hidden: number;
		readonly suspectedInstructions: boolean;
		readonly targets: readonly LinkTarget[];
	},
): ReadMessage {
	const { maxChars, quotedHistoryChars } = hygieneLimits(options);
	const removals = { hidden: initial.hidden, invisible: 0, quoted: 0, truncated: 0, uris: 0 };
	let text = input
		.replace(INVISIBLE, (match) => {
			removals.invisible += match.length;
			return "";
		})
		.normalize("NFC")
		.replace(/\r\n?|\u2028|\u2029/g, "\n");
	const suspectedInstructions = initial.suspectedInstructions || instructionLike(text);
	const numbers = new LinkNumbers();
	const links: { index: number; host: string }[] = [];
	const notes: string[] = [];
	const annotate = (target: LinkTarget | undefined): string => {
		if (!target) return "";
		const { host } = target;
		const index = numbers.of(target);
		if (index === links.length + 1) links.push({ index, host });
		return placeholder(notes.push(linkNote(host, index)));
	};
	text = text
		// One pass over anchors and addresses alike, so that the numbers follow the text.
		.replace(ANCHOR_OR_ADDRESS, (value: string, anchor: string | undefined) => {
			if (anchor !== undefined) return annotate(initial.targets[Number(anchor) - 1]);
			// Match the outer token once so nested HTTP text cannot shrink a removed URI's count.
			if (!/^https?:/i.test(value)) {
				removals.uris += value.length;
				return "";
			}
			const end = addressEnd(value);
			return annotate(linkTarget(value.slice(0, end))) + value.slice(end);
		})
		// Only the hub writes annotations: a sender's own text in their form gets another name.
		.replace(/\[link(?=:[^\S\n]|[^\S\n]+\d)/g, "[source link")
		.replace(/\uE000(\d+)\uE001/g, (_placeholder, note: string) => notes[Number(note) - 1] ?? "");
	let remaining = quotedHistoryChars;
	let quotedTail = false;
	text = text
		.split("\n")
		.flatMap((line) => {
			let trimmed = line.replace(/[^\S\n]+/g, " ").trim();
			if (/^(?:On .{1,200}wrote:\s*$|-{2,}\s*Original Message\s*-*)/i.test(trimmed))
				quotedTail = true;
			if (quotedTail && !trimmed.startsWith(">")) trimmed = `> ${trimmed}`;
			if (!/^>/.test(trimmed)) return [trimmed];
			const kept = hygienePrefix(trimmed, remaining, links);
			remaining -= kept.length;
			removals.quoted += trimmed.length - kept.length;
			return kept ? [kept] : [];
		})
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	const kept = hygienePrefix(text, maxChars, links);
	removals.truncated = text.length - kept.length;
	text = kept.trimEnd();
	// A reference table must never reveal links from discarded history or truncated output.
	const visible = new Set(
		Array.from(text.matchAll(/\[link (\d+): [^\]\n]+\]/g), (match) => Number(match[1])),
	);
	return {
		body: {
			text,
			removals,
			links: links.filter((link) => visible.has(link.index)),
			suspectedInstructions,
		},
		linkAddresses: numbers.addresses,
	};
}

export function readText(input: string, options: HygieneOptions = {}): ReadMessage {
	boundedText(input);
	return finishHygiene(sourceText(input), options, {
		hidden: 0,
		suspectedInstructions: false,
		targets: [],
	});
}

export function cleanText(input: string, options: HygieneOptions = {}): HygieneResult {
	return readText(input, options).body;
}
