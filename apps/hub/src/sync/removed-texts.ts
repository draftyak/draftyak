import type { SqlTransaction } from "../store/store.ts";

/** What one step takes out of the index at most: so many characters, and some for each text. */
const STEP_CHARACTERS = 100_000;
const TEXT_CHARACTERS = 250;

interface RemovedText {
	readonly seq: number;
	readonly characters: number;
}

/**
 * Takes deleted texts out of the search index in one short step, the oldest first. Until then no
 * search finds them. With an account, only that one's.
 */
export function clearRemovedTexts(
	sql: SqlTransaction,
	accountId: string | null = null,
): { readonly count: number; readonly more: boolean } {
	const after = (seq: number): RemovedText | undefined =>
		sql.get(
			`SELECT seq,length(subject)+length(addresses)+length(cleaned_body) AS characters
 FROM main.content_parsed_removed
 WHERE seq>? AND account_id=coalesce(?,account_id) ORDER BY seq LIMIT 1`,
			[seq, accountId],
		);
	let count = 0;
	let text = after(0);
	for (let left = STEP_CHARACTERS; text !== undefined && left > 0; count++) {
		sql.run("DELETE FROM main.content_parsed_removed WHERE seq=?", [text.seq]);
		left -= TEXT_CHARACTERS + text.characters;
		text = after(text.seq);
	}
	return { count, more: text !== undefined };
}
