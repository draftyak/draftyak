import type { SyncPage, SyncRequest } from "@draftyak/protocol/channel-v1";
import type { PluginContext } from "@draftyak/sdk";
import { syncGmailInitial } from "./history/initial.ts";
import { syncGmailHistory } from "./sync-history.ts";

/** One page of changes: a first or repeated scan lists the mailbox, a delta reads its history. */
export function syncGmail(context: PluginContext, request: SyncRequest): Promise<SyncPage> {
	return request.mode === "delta"
		? syncGmailHistory(context, request)
		: syncGmailInitial(context, request);
}
