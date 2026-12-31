import type { MockPlugin } from "@draftyak/plugin-testkit";
import { CHANNEL_V1, type SelectedContinuation } from "@draftyak/protocol/channel-v1";
import type {
	ChatConversationChange,
	ChatMessageChange,
} from "@draftyak/protocol/normalized-change";
import {
	defineChannelPlugin,
	type PluginContext,
	PluginError,
	parseRetryAfter,
} from "@draftyak/sdk";

interface SlackMessage {
	readonly ts: string;
	readonly user: string;
	readonly text: string;
	readonly thread_ts?: string;
	readonly reply_count?: number;
}
interface SlackConversation {
	readonly id: string;
	readonly name: string;
	readonly is_private: boolean;
	readonly is_shared: boolean;
	readonly is_ext_shared: boolean;
	readonly is_archived: boolean;
	readonly is_member: boolean;
	readonly num_members: number;
}
interface SlackReply {
	readonly ok: boolean;
	readonly error?: string;
	readonly user_id?: string;
	readonly channel?: SlackConversation;
	readonly channels?: readonly SlackConversation[];
	readonly messages?: readonly SlackMessage[];
	readonly is_limited?: boolean;
	readonly response_metadata?: { readonly next_cursor?: string };
}

const manifest = {
	id: "contract-chat",
	version: "1.0.0",
	kind: "channel",
	sdk: "1.0.0",
	runtime: "node",
	isolation: "standard",
	contract: { extension: CHANNEL_V1, version: 1 },
	auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
	credentials: { mode: "brokered", urlSecrets: [] },
	permissions: {},
	dataClasses: ["slack.content"],
	license: "Apache-2.0",
	egress: { profile: "slack-v1" },
	send: { render: "slack-postmessage" },
};

/** The one conversation that this example syncs. */
const CONVERSATION = "C0DYTEST01";
const PAGE = "2";

async function ask(
	context: PluginContext,
	method: string,
	query: Readonly<Record<string, string | undefined>> = {},
): Promise<SlackReply> {
	const url = new URL(`https://slack.com/api/${method}`);
	for (const [name, value] of Object.entries(query)) if (value) url.searchParams.set(name, value);
	const response = await context.fetch(url);
	if (response.status === 429) {
		const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), Date.now());
		throw new PluginError("RATE_LIMITED", retryAfterMs === null ? {} : { retryAfterMs });
	}
	if (!response.ok) throw new PluginError("TRANSIENT");
	const reply = (await response.json()) as SlackReply;
	if (reply.ok) return reply;
	if (reply.error === "invalid_ts_oldest") throw new PluginError("CURSOR_EXPIRED");
	throw new PluginError(reply.error?.endsWith("_not_found") ? "NOT_FOUND" : "TRANSIENT");
}

const conversation = (row: SlackConversation): ChatConversationChange => ({
	kind: "chat.conversation",
	channelId: row.id,
	name: row.name,
	type: row.is_private ? "private" : "public",
	external: row.is_ext_shared,
	shared: row.is_shared,
	memberCount: row.num_members,
	archived: row.is_archived,
	member: row.is_member,
});
const messages = (channelId: string, reply: SlackReply): ChatMessageChange[] =>
	(reply.messages ?? []).map((row) => ({
		kind: "chat.message",
		channelId,
		ts: row.ts,
		...(row.thread_ts ? { threadTs: row.thread_ts } : {}),
		sentAt: Math.trunc(Number(row.ts) * 1000),
		author: { kind: "user", id: row.user },
		text: row.text,
	}));

async function readConversation(
	context: PluginContext,
	channel: string,
): Promise<ChatConversationChange> {
	const reply = await ask(context, "conversations.info", { channel, include_num_members: "true" });
	if (reply.channel === undefined) throw new PluginError("TRANSIENT");
	return conversation(reply.channel);
}

function continuation(reply: SlackReply): SelectedContinuation {
	const cursor = reply.response_metadata?.next_cursor;
	if (cursor) return { state: "more", cursor };
	return { state: reply.is_limited ? "truncated" : "complete" };
}

/** One Slack conversation, read by polling. */
export const chatExample: MockPlugin = {
	manifest,
	entry: defineChannelPlugin({
		manifest,
		describe: () => ({ channel: "chat", mutations: [], attachments: false, listen: true }),
		async probe(_args, context) {
			await ask(context, "auth.test");
			return { status: "ok" };
		},
		// A cursor is where this listing began, the newest message it met, and the provider's cursor.
		async sync(args, context) {
			const since = args.mode === "delta" ? 0 : args.since;
			const start = (since / 1000).toFixed(6);
			const [oldest = start, newest = start, ...rest] = args.cursor?.split("/") ?? [];
			const next = rest.join("/");
			const first = next === "";
			const facts =
				first && args.mode !== "delta" ? [await readConversation(context, CONVERSATION)] : [];
			const reply = await ask(context, "conversations.history", {
				channel: CONVERSATION,
				oldest,
				cursor: next,
				limit: PAGE,
			});
			const top = (first && reply.messages?.[0]?.ts) || newest;
			const more = reply.response_metadata?.next_cursor;
			return {
				changes: [...facts, ...messages(CONVERSATION, reply)],
				cursor: more ? `${oldest}/${top}/${more}` : `${top}/${top}/`,
				more: Boolean(more),
			};
		},
		async syncSelected({ work, cursor }, context) {
			const replies = work.kind === "slack.replies";
			const reply = await ask(context, `conversations.${replies ? "replies" : "history"}`, {
				channel: work.channelId,
				ts: replies ? work.threadTs : undefined,
				oldest: work.window.oldest,
				latest: work.window.latest,
				inclusive: String(work.window.inclusive),
				cursor,
				limit: PAGE,
			});
			return {
				work,
				changes: messages(work.channelId, reply),
				replyCounts: (reply.messages ?? []).flatMap(({ ts, reply_count: count }) =>
					count === undefined ? [] : [{ ts, count }],
				),
				continuation: continuation(reply),
			};
		},
		async syncSelectedCatalog(args, context) {
			if (args.work.kind === "slack.info")
				return {
					work: args.work,
					conversation: await readConversation(context, args.work.channelId),
					continuation: { state: "complete" },
				};
			const reply = await ask(context, "users.conversations", {
				types: "public_channel,private_channel",
				cursor: "cursor" in args ? args.cursor : undefined,
				limit: PAGE,
			});
			return {
				work: args.work,
				conversations: (reply.channels ?? []).map(({ id, name, is_private }) => ({
					channelId: id,
					type: is_private ? "private" : "public",
					name,
				})),
				continuation: continuation(reply),
			};
		},
		async fetchBody({ message }, context) {
			if (message.kind !== "chat") throw new PluginError("INVALID_INPUT");
			const { channelId: channel, ts } = message;
			const reply = await ask(context, "conversations.history", {
				channel,
				oldest: ts,
				latest: ts,
				inclusive: "true",
				limit: "1",
			});
			const [found] = messages(channel, reply);
			if (found === undefined) throw new PluginError("NOT_FOUND");
			return { message: found };
		},
		async send(args, context) {
			const response = await context.fetch(args.url, {
				method: args.method,
				headers: { "content-type": args.contentType },
				body: args.body,
				sendTicket: context.sendTicket,
			});
			const reply = response.ok
				? ((await response.json()) as { ok: boolean; channel: string; ts: string })
				: undefined;
			if (!reply?.ok) throw new PluginError("SEND_REJECTED");
			return { message: { kind: "chat", channelId: reply.channel, ts: reply.ts } };
		},
		async reconcileSend({ attemptAt, target }, context) {
			if (target.kind !== "chat") throw new PluginError("INVALID_INPUT");
			const { user_id: self } = await ask(context, "auth.test");
			const reply = await ask(context, "conversations.history", {
				channel: target.channelId,
				oldest: (attemptAt / 1000).toFixed(6),
				limit: "50",
			});
			return {
				candidates: messages(target.channelId, reply).filter(({ author }) => author.id === self),
				complete: !reply.response_metadata?.next_cursor,
			};
		},
		// A lease needs no connection of its own, and this example opens none.
		listen: ({ leaseMs }) => ({ leaseMs }),
	}),
};
