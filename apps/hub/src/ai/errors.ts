import type { DraftRunFailure } from "./runs.ts";

export type DraftingCode =
	| "DRAFT_UNAVAILABLE"
	| "DRAFT_BUSY"
	/** The account's one job is another one than a draft, such as a page of its mail. */
	| "ACCOUNT_BUSY"
	| "DRAFT_CHANGED"
	| "DRAFT_CANCELLED"
	/** The draft can take no further author or revision, so no answer could be kept. */
	| "DRAFT_FULL"
	/** A model would see the thread only in part: it is too long, or a text is still to come. */
	| "THREAD_INCOMPLETE"
	/** A message of the thread can't be read, however long one waits. */
	| "THREAD_UNREADABLE";

/** Fixed codes only. A run that ended without a draft also names its reason. */
export class DraftingError extends Error {
	readonly code: DraftingCode;
	readonly reason: DraftRunFailure | null;
	constructor(code: DraftingCode = "DRAFT_UNAVAILABLE", reason: DraftRunFailure | null = null) {
		super(code);
		this.name = "DraftingError";
		this.code = code;
		this.reason = reason;
	}
}

/** Keeps a fixed refusal and hides every other error. */
export function draftingError(error: unknown): DraftingError {
	return error instanceof DraftingError ? error : new DraftingError();
}
