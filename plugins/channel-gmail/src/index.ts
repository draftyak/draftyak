import { mutateGmail } from "@draftyak/gmail-mutations";
import { MUTATIONS } from "@draftyak/protocol/channel-v1";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import { defineChannelPlugin, type PluginEntry, PluginError } from "@draftyak/sdk";
import { GMAIL_PLUGIN_MANIFEST } from "./manifest.ts";
import { fetchGmailBody, probeGmail } from "./read.ts";
import { reconcileGmailSend } from "./reconcile.ts";
import { gmailSend } from "./send.ts";
import { syncGmail } from "./sync-data.ts";

function unsupported(): never {
	throw new PluginError("UNSUPPORTED");
}

/**
 * The Gmail channel for one account. In read-only mode it holds no organize or send handler, so
 * it refuses both by itself, under the same tool list the host pinned for the release.
 */
export function createGmailPlugin(mode: AccountMode): PluginEntry {
	if (mode !== "full" && mode !== "read_only") throw new TypeError("Account mode refused");
	const full = mode === "full";
	return defineChannelPlugin({
		manifest: GMAIL_PLUGIN_MANIFEST,
		describe: () => ({
			channel: "email",
			mutations: full ? MUTATIONS : [],
			attachments: false,
			listen: false,
		}),
		probe: (_args, context) => probeGmail(context),
		sync: (request, context) => syncGmail(context, request),
		fetchBody: ({ message }, context) => fetchGmailBody(context, message),
		mutate: full ? mutateGmail : unsupported,
		send: full ? gmailSend : unsupported,
		reconcileSend: (args, context) => reconcileGmailSend(context, args),
	});
}
