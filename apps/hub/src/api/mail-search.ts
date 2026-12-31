import { createHash } from "node:crypto";
import type { EmailConversation } from "@draftyak/protocol/entities/conversation";
import { NEWEST, type Position, positionOf } from "../sync/listing.ts";
import type { SearchPlace } from "../sync/search-place.ts";

export interface MailSearchHit {
	readonly messageId: string;
	readonly sentAt: number;
	readonly conversation: EmailConversation;
	/** Text of the mail around a word that was found, or null when no such place is known. */
	readonly place: (SearchPlace & { readonly untrusted: true }) | null;
}
/** The mail of one account that has every word of the query, the newest first. */
export interface MailSearchPage {
	readonly accountId: string;
	readonly hits: readonly MailSearchHit[];
	readonly nextBefore: string | null;
	/** The time of the oldest mail that a search looks at. */
	readonly oldestAt: number | null;
	/** False while the hub still lists the account's mail for the first time. */
	readonly complete: boolean;
}

export interface MailSearchPosition extends Position {
	readonly seal: string | null;
}
const CURSOR = /^([^.]{1,16}\.[^.]{26})\.([0-9a-f]{32})$/;

/** Ties a cursor to its search: no other query, account or owner can go on from it. */
export const mailSearchSeal = (search: readonly (string | number)[]): string =>
	createHash("sha256").update(JSON.stringify(search)).digest("hex").slice(0, 32);

/** Undefined for everything that no page can have given out. */
export function mailSearchPosition(value: unknown): MailSearchPosition | undefined {
	if (value === null) return { ...NEWEST, seal: null };
	const [, place, seal] = (typeof value === "string" && CURSOR.exec(value)) || [];
	const found = place === undefined ? undefined : positionOf(place);
	return found === undefined || seal === undefined ? undefined : { ...found, seal };
}
