import { createFake } from "@draftyak/fakes";
import type { ChannelContractFixture } from "@draftyak/plugin-testkit";
import type { ChatMessageChange } from "@draftyak/protocol/normalized-change";
import { newId } from "../../../src/kernel/ids.ts";
import { pluginRecorder } from "./recorder.ts";

interface Post {
	readonly ts: string;
	readonly user: string;
	readonly text: string;
	readonly thread_ts?: string;
	readonly reply_count?: number;
}

const CHANNEL = "C0DYTEST01";
const PRIVATE = "C0DYTEST02";
const SELF = "U0DYTESTME";
const PEER = "U0DYTEST01";
const FIRST = "1800000000.000100";
const REPLY = "1800000050.000150";
const SECOND = "1800000100.000200";
const THIRD = "1800000200.000300";
const FOURTH = "1800000300.000400";
const SENT = "1800000400.000500";
const BEGINNING = "1799999999.000000";
/** The workspace keeps nothing older. */
const RETAINED = 1_700_000_000;

const facts = (id: string, name: string, isPrivate: boolean) => ({
	id,
	name,
	is_private: isPrivate,
	is_shared: isPrivate,
	is_ext_shared: false,
	is_archived: false,
	is_member: true,
	num_members: 3,
});
const CHANNELS = [
	facts(CHANNEL, "dytest-one", false),
	facts(PRIVATE, "dytest-two", true),
	facts("C0DYTEST03", "dytest-three", false),
];

const change = (ts: string, sentAt: number, text: string, user: string = PEER) =>
	({
		kind: "chat.message",
		channelId: CHANNEL,
		ts,
		sentAt,
		author: { kind: "user", id: user },
		text,
	}) satisfies ChatMessageChange;
const root = { ...change(FIRST, 1_800_000_000_000, "DYTEST first"), threadTs: FIRST };
const reply = { ...change(REPLY, 1_800_000_050_000, "DYTEST reply", SELF), threadTs: FIRST };
const second = change(SECOND, 1_800_000_100_000, "DYTEST second");
const third = change(THIRD, 1_800_000_200_000, "DYTEST third");
const fourth = change(FOURTH, 1_800_000_300_000, "DYTEST fourth");
const sent = change(SENT, 1_800_000_400_000, "DYTEST approved", SELF);
const conversation = {
	kind: "chat.conversation",
	channelId: CHANNEL,
	name: "dytest-one",
	type: "public",
	external: false,
	shared: false,
	memberCount: 3,
	archived: false,
	member: true,
} as const;

/** A Slack workspace with one busy channel, as far as the example channel asks for it. */
function slack() {
	const posts: Post[] = [
		{ ts: FIRST, user: PEER, text: "DYTEST first", thread_ts: FIRST, reply_count: 1 },
		{ ts: REPLY, user: SELF, text: "DYTEST reply", thread_ts: FIRST },
		{ ts: SECOND, user: PEER, text: "DYTEST second" },
		{ ts: THIRD, user: PEER, text: "DYTEST third" },
	];
	const expired = new Set<string>();
	const page = <T>(key: string, rows: readonly T[], query: URLSearchParams) => {
		const from = Number(query.get("cursor")?.slice(1) ?? 0);
		const to = from + Number(query.get("limit"));
		const next = to < rows.length ? `p${to}` : "";
		return { ok: true, [key]: rows.slice(from, to), response_metadata: { next_cursor: next } };
	};
	const within = (query: URLSearchParams) => {
		const oldest = Number(query.get("oldest") ?? 0);
		const latest = Number(query.get("latest") ?? Number.POSITIVE_INFINITY);
		const inclusive = query.get("inclusive") === "true";
		return (ts: string): boolean => {
			const at = Number(ts);
			return (at > oldest && at < latest) || (inclusive && (at === oldest || at === latest));
		};
	};
	const answer = async (method: string, query: URLSearchParams, request: Request) => {
		const channel = CHANNELS.find(({ id }) => id === query.get("channel"));
		const inside = within(query);
		if (method === "auth.test") return { ok: true, user_id: SELF };
		if (method === "users.conversations") return page("channels", CHANNELS, query);
		if (method === "chat.postMessage" && request.method === "POST") {
			const { channel: target, text } = (await request.json()) as { channel: string; text: string };
			posts.push({ ts: SENT, user: SELF, text });
			return { ok: true, channel: target, ts: SENT };
		}
		if (channel === undefined) return { ok: false, error: "channel_not_found" };
		if (method === "conversations.info") return { ok: true, channel };
		if (method === "conversations.replies") {
			const thread = posts.filter(({ thread_ts }) => thread_ts === query.get("ts"));
			return page(
				"messages",
				thread.filter(({ ts }) => ts === query.get("ts") || inside(ts)),
				query,
			);
		}
		if (method !== "conversations.history") return { ok: false, error: "unknown_method" };
		const oldest = query.get("oldest") ?? "0";
		if (expired.has(oldest)) return { ok: false, error: "invalid_ts_oldest" };
		const roots = posts.filter(({ ts, thread_ts }) => (thread_ts ?? ts) === ts && inside(ts));
		return { ...page("messages", roots.reverse(), query), is_limited: Number(oldest) < RETAINED };
	};
	const fake = createFake(
		{
			async fetch(request) {
				const { pathname, searchParams } = new URL(request.url);
				return Response.json(await answer(pathname.replace("/api/", ""), searchParams, request));
			},
		},
		{ host: "slack.com", recorder: pluginRecorder() },
	);
	return {
		fake,
		post: (value: Post) => void posts.push(value),
		expire: () => {
			for (const { ts } of posts) expired.add(ts);
		},
	};
}

export function chatFixture(): ChannelContractFixture {
	const { fake, post, expire } = slack();
	const complete = { state: "complete" } as const;
	const history = { kind: "slack.history", channelId: CHANNEL } as const;
	const recent = { oldest: BEGINNING, latest: THIRD, inclusive: true };
	const older = { oldest: "1600000000.000000", latest: BEGINNING, inclusive: true };
	const thread = {
		kind: "slack.replies",
		channelId: CHANNEL,
		threadTs: FIRST,
		window: { oldest: BEGINNING, latest: SECOND, inclusive: false },
	} as const;
	const info = { kind: "slack.info", channelId: PRIVATE } as const;
	return {
		upstreams: [fake],
		sync: {
			since: 1_799_999_999_000,
			initial: [conversation, third, second, root],
			addDelta() {
				post({ ts: FOURTH, user: PEER, text: "DYTEST fourth" });
				return [fourth];
			},
			resync: () => [conversation, fourth, third, second, root],
			expireCursor: expire,
		},
		selectedSync: [
			{
				request: { mode: "selected", work: { ...history, window: recent } },
				pages: [
					{
						work: { ...history, window: recent },
						changes: [third, second],
						replyCounts: [],
						continuation: { state: "more", cursor: "p2" },
					},
					{
						work: { ...history, window: recent },
						changes: [root],
						replyCounts: [{ ts: FIRST, count: 1 }],
						continuation: complete,
					},
				],
			},
			{
				request: { mode: "selected", work: { ...history, window: older } },
				pages: [
					{
						work: { ...history, window: older },
						changes: [],
						replyCounts: [],
						continuation: { state: "truncated" },
					},
				],
			},
			{
				request: { mode: "selected", work: thread },
				pages: [
					{
						work: thread,
						changes: [root, reply],
						replyCounts: [{ ts: FIRST, count: 1 }],
						continuation: complete,
					},
				],
			},
		],
		selectedCatalogSync: [
			{
				request: { mode: "selected", work: { kind: "slack.catalog" } },
				pages: [
					{
						work: { kind: "slack.catalog" },
						conversations: [
							{ channelId: CHANNEL, type: "public", name: "dytest-one" },
							{ channelId: PRIVATE, type: "private", name: "dytest-two" },
						],
						continuation: { state: "more", cursor: "p2" },
					},
					{
						work: { kind: "slack.catalog" },
						conversations: [{ channelId: "C0DYTEST03", type: "public", name: "dytest-three" }],
						continuation: complete,
					},
				],
			},
			{
				request: { mode: "selected", work: info },
				pages: [
					{
						work: info,
						conversation: {
							...conversation,
							channelId: PRIVATE,
							name: "dytest-two",
							type: "private",
							shared: true,
						},
						continuation: complete,
					},
				],
			},
		],
		body: { message: { kind: "chat", channelId: CHANNEL, ts: SECOND }, expected: second },
		send: {
			rendered: {
				outboxId: newId(),
				method: "POST",
				url: "https://slack.com/api/chat.postMessage",
				headers: [["content-type", "application/json"]],
				body: new TextEncoder().encode(
					JSON.stringify({ channel: CHANNEL, text: "DYTEST approved" }),
				),
			},
			expectedMessage: { kind: "chat", channelId: CHANNEL, ts: SENT },
			reconcile: {
				arguments: {
					attemptAt: 1_800_000_350_000,
					target: { kind: "chat", channelId: CHANNEL },
				},
				expected: { candidates: [sent], complete: true },
			},
		},
		errors: [
			{
				name: "channel_body_fetch",
				arguments: { message: { kind: "chat", channelId: CHANNEL, ts: "1800000001.000000" } },
				code: "NOT_FOUND",
			},
			{
				name: "channel_body_fetch",
				arguments: { message: { kind: "chat", channelId: "C0DYTEST99", ts: FIRST } },
				code: "NOT_FOUND",
			},
			{
				name: "channel_probe",
				arguments: {},
				code: "RATE_LIMITED",
				retryAfterMs: 1_000,
				prepare: () => fake.faults.add({ kind: "rate-limit", retryAfter: 1 }),
			},
		],
	};
}
