import { boundedText, type DraftPromptInput } from "@draftyak/content";
import { normalizeDraftBody } from "../drafts/normalize.ts";

/** The prompt's own bound for one part of the owner context, in UTF-8 bytes. */
export const MAX_STYLE_NOTES_BYTES = 8_000;

/** The owner's writing notes, only as checkStyleNotes returned them. */
export interface StyleNotes {
	readonly text: string;
}

export class StyleNotesError extends Error {
	readonly code = "STYLE_NOTES_REFUSED";
	constructor() {
		super("Style notes refused");
		this.name = "StyleNotesError";
	}
}

const checked = new WeakSet<StyleNotes>();

/** Takes what the owner typed or its stored copy; never pass text from a message. */
export function checkStyleNotes(input: unknown): StyleNotes {
	try {
		const text = normalizeDraftBody(input as string);
		boundedText(text, MAX_STYLE_NOTES_BYTES);
		const notes: StyleNotes = Object.freeze({ text });
		checked.add(notes);
		return notes;
	} catch {
		throw new StyleNotesError();
	}
}

/** Puts the notes in the owner context of a mail or chat prompt; its messages stay as they are. */
export function withStyleNotes<Input extends { readonly owner?: DraftPromptInput["owner"] }>(
	input: Input,
	notes: StyleNotes,
): Input {
	if (!checked.has(notes)) throw new StyleNotesError();
	return { ...input, owner: { ...input.owner, styleNotes: notes.text } };
}
