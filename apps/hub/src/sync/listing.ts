import { PageCursor } from "@draftyak/protocol/inbox-api";

/**
 * SQL on a message row `m`: the provider keeps the mail neither in its trash nor as spam.
 * Label ids are exact, so a label that a user calls "Trash" hides nothing.
 */
export const OUTSIDE_TRASH_AND_SPAM = `NOT EXISTS
 (SELECT 1 FROM json_each(m.label_json) WHERE value IN ('TRASH','SPAM'))`;

/** A place in a list that shows the newest mail first. */
export interface Position {
	readonly at: number;
	readonly id: string;
}
// Sorts after every id, so this position stands before the first row.
export const NEWEST: Position = Object.freeze({ at: Number.MAX_SAFE_INTEGER, id: "~" });

export const cursorOf = ({ at, id }: Position): string => `${at}.${id}`;

/** Undefined for everything that no page can have given out. */
export function positionOf(value: unknown): Position | undefined {
	if (value === null) return NEWEST;
	const cursor = typeof value === "string" ? PageCursor.safeParse(value) : undefined;
	const [at, id] = cursor?.success ? cursor.data.split(".") : [];
	if (id === undefined || !Number.isSafeInteger(Number(at))) return undefined;
	return { at: Number(at), id };
}
