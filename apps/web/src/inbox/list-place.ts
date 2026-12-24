import type { Conversation } from "@draftyak/protocol/entities/conversation";

export interface ListPosition {
	readonly rows: readonly Conversation[];
	readonly scrollTop: number;
}

/** Remembers where a list was when it left the screen, for when it comes back. */
export interface ListPlace {
	readonly read: () => ListPosition | undefined;
	readonly keep: (position: ListPosition) => void;
}

export function createListPlace(): ListPlace {
	let last: ListPosition | undefined;
	return Object.freeze({
		read: () => last,
		keep(position: ListPosition): void {
			last = position;
		},
	});
}
