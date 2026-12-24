import type { Mutation } from "@draftyak/protocol/channel-v1";
import type { WorkDatabase, WorkScope } from "../../jobs/database.ts";
import type { MetadataAccountRef } from "../../sync/account-ref.ts";
import { NativeChatError, type NativeChatStore } from "../../sync/chat-store.ts";
import { boolean, data, invalid, keys, text } from "./validation.ts";

export type SlackOrganizeAction = Exclude<Mutation, "label" | "unlabel">;
/** The hub's own flags. Slack's archive and read markers are separate and stay as they are. */
export interface SlackOrganizeState {
	readonly archived: boolean;
	readonly read: boolean;
}
export interface SlackOrganizePlan extends SlackOrganizeState {
	readonly conversationId: string;
	readonly changed: boolean;
	readonly changedAtSlack: false;
}

const ACTIONS: Readonly<Record<SlackOrganizeAction, Partial<SlackOrganizeState>>> = Object.freeze({
	archive: Object.freeze({ archived: true }),
	unarchive: Object.freeze({ archived: false }),
	read: Object.freeze({ read: true }),
	unread: Object.freeze({ read: false }),
});

/** Checks one change and works out the new flags. It stores nothing: the caller does, in `scope`. */
export function planSlackOrganize(
	native: { readonly database: WorkDatabase; readonly chat: NativeChatStore },
	scope: WorkScope,
	ref: MetadataAccountRef,
	command: { readonly conversationId: string; readonly action: SlackOrganizeAction },
	current: SlackOrganizeState,
): SlackOrganizePlan {
	const row = data(command);
	keys(row, ["conversationId", "action"]);
	const conversationId = text(row.conversationId, 26);
	const action = Object.keys(ACTIONS).find((name) => name === row.action);
	if (!action) invalid();
	const flags = data(current);
	const before = { archived: boolean(flags.archived), read: boolean(flags.read) };
	const after = { ...before, ...ACTIONS[action as SlackOrganizeAction] };

	// Refuses every account but the owner's active one, in its current generation and mode.
	native.chat.checkpoint(scope, ref);
	const owned = native.database
		.sql(scope)
		.get("SELECT 1 FROM main.chatcontent_threads WHERE id=? AND account_id=? AND generation=?", [
			conversationId,
			ref.accountId,
			ref.generation,
		]);
	if (ref.mode !== "full" || !owned) {
		native.database.abort(scope);
		throw new NativeChatError();
	}
	return Object.freeze({
		conversationId,
		...after,
		changed: after.archived !== before.archived || after.read !== before.read,
		changedAtSlack: false,
	});
}
