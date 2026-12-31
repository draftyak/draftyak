import type { MockPlugin } from "@draftyak/plugin-testkit";
import { CHANNEL_V1 } from "@draftyak/protocol/channel-v1";
import type { PluginErrorCode } from "@draftyak/protocol/errors";
import type {
	EmailMessageChange,
	MessageBody,
	PluginChange,
} from "@draftyak/protocol/normalized-change";
import {
	defineChannelPlugin,
	type HostFetchInit,
	type PluginContext,
	PluginError,
	parseGmailRetryAfter,
} from "@draftyak/sdk";

interface GmailMessage {
	readonly id: string;
	readonly threadId: string;
	readonly labelIds: readonly string[];
	readonly internalDate: string;
	readonly sizeEstimate: number;
	readonly raw?: string;
}
interface GmailList {
	readonly messages?: readonly { readonly id: string }[];
	readonly nextPageToken?: string;
}
interface GmailHistory {
	readonly history?: readonly {
		readonly messagesAdded?: readonly { readonly message: { readonly id: string } }[];
	}[];
	readonly historyId: string;
	readonly nextPageToken?: string;
}

const manifest = {
	id: "contract-mail",
	version: "1.0.0",
	kind: "channel",
	sdk: "1.0.0",
	runtime: "node",
	isolation: "standard",
	contract: { extension: CHANNEL_V1, version: 1 },
	auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["gmail.content"],
	license: "Apache-2.0",
	egress: { profile: "gmail-v1" },
	send: { render: "gmail-rfc5322" },
};

const JSON_BODY = { "content-type": "application/json" };

async function ask<T>(
	context: PluginContext,
	path: string,
	query: Readonly<Record<string, string | undefined>> = {},
	init: HostFetchInit = {},
	missing: PluginErrorCode = "NOT_FOUND",
): Promise<T> {
	const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
	for (const [name, value] of Object.entries(query)) if (value) url.searchParams.set(name, value);
	const response = await context.fetch(url, init);
	if (response.status === 429) {
		const retryAfterMs = parseGmailRetryAfter(response.headers.get("retry-after"), Date.now);
		throw new PluginError("RATE_LIMITED", retryAfterMs === null ? {} : { retryAfterMs });
	}
	if (!response.ok) throw new PluginError(response.status === 404 ? missing : "TRANSIENT");
	return (response.status === 204 ? undefined : await response.json()) as T;
}

const read = (context: PluginContext, id: string, format: "minimal" | "raw") =>
	ask<GmailMessage>(context, `messages/${encodeURIComponent(id)}`, { format });
const message = (row: GmailMessage): EmailMessageChange => ({
	kind: "email.message",
	providerId: row.id,
	threadId: row.threadId,
	internalDate: Number(row.internalDate),
	labelIds: row.labelIds,
	sizeBytes: row.sizeEstimate,
});
const body = (row: GmailMessage): MessageBody => ({
	...message(row),
	raw: { base64: (row.raw ?? "").replace(/=+$/, "") },
});

/** A Gmail mailbox, read and organized by polling. */
export const mailExample: MockPlugin = {
	manifest,
	entry: defineChannelPlugin({
		manifest,
		describe: () => ({
			channel: "email",
			mutations: ["archive", "read", "label"],
			attachments: false,
			listen: false,
		}),
		async probe(_args, context) {
			await ask(context, "profile");
			return { status: "ok" };
		},
		// A cursor is the history position to go on from, then the page of the listing that is open.
		async sync(args, context) {
			const [position = "", ...rest] = args.cursor?.split("/") ?? [];
			const pageToken = rest.join("/");
			const changes: PluginChange[] = [];
			const add = async (id: string): Promise<void> => {
				changes.push(message(await read(context, id, "minimal")));
			};
			if (args.mode === "delta") {
				const query = { startHistoryId: position, pageToken };
				const page = await ask<GmailHistory>(context, "history", query, {}, "CURSOR_EXPIRED");
				for (const row of page.history ?? [])
					for (const added of row.messagesAdded ?? []) await add(added.message.id);
				const next = page.nextPageToken;
				return {
					changes,
					cursor: next ? `${position}/${next}` : `${page.historyId}/`,
					more: next !== undefined,
				};
			}
			// Taken before the listing, so a message that arrives meanwhile is in the next delta.
			const { historyId } = position
				? { historyId: position }
				: await ask<{ historyId: string }>(context, "profile");
			const page = await ask<GmailList>(context, "messages", {
				q: `after:${Math.trunc(args.since / 1000)}`,
				maxResults: "2",
				pageToken,
			});
			for (const { id } of page.messages ?? []) await add(id);
			const next = page.nextPageToken;
			return { changes, cursor: `${historyId}/${next ?? ""}`, more: next !== undefined };
		},
		async fetchBody({ message: ref }, context) {
			if (ref.kind !== "email") throw new PluginError("INVALID_INPUT");
			return { message: body(await read(context, ref.providerId, "raw")) };
		},
		async mutate(args, context) {
			const change =
				args.op === "label"
					? { addLabelIds: args.labelIds }
					: args.op === "archive"
						? { removeLabelIds: ["INBOX"] }
						: args.op === "read"
							? { removeLabelIds: ["UNREAD"] }
							: undefined;
			if (change === undefined) throw new PluginError("UNSUPPORTED");
			const ids = args.messages.map((ref) => {
				if (ref.kind !== "email") throw new PluginError("INVALID_INPUT");
				return ref.providerId;
			});
			await ask(
				context,
				"messages/batchModify",
				{},
				{ method: "POST", headers: JSON_BODY, body: JSON.stringify({ ids, ...change }) },
			);
			return {};
		},
		async send(args, context) {
			const response = await context.fetch(args.url, {
				method: args.method,
				headers: { "content-type": args.contentType },
				body: args.body,
				sendTicket: context.sendTicket,
			});
			if (!response.ok) throw new PluginError("SEND_REJECTED");
			const { id } = (await response.json()) as { id: string };
			return { message: { kind: "email", providerId: id } };
		},
		async reconcileSend({ attemptAt, target }, context) {
			if (target.kind !== "email") throw new PluginError("INVALID_INPUT");
			const id = target.rfc822MessageId?.slice(1, -1);
			const page = await ask<GmailList>(context, "messages", {
				q: id ? `rfc822msgid:${id}` : `in:sent after:${Math.trunc(attemptAt / 1000)}`,
				maxResults: "50",
			});
			const candidates: MessageBody[] = [];
			for (const row of page.messages ?? [])
				candidates.push(body(await read(context, row.id, "raw")));
			return { candidates, complete: page.nextPageToken === undefined };
		},
	}),
};
