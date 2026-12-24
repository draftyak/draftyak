import type { ChatAccount } from "@draftyak/protocol/entities/account/chat";
import { HOST_REQUEST_TIMEOUT_MS } from "@draftyak/protocol/host-channel";
import { parseStrict } from "@draftyak/protocol/jcs";
import { ProviderId } from "@draftyak/protocol/normalized-change";
import { SEND_TICKET_TTL_MS } from "@draftyak/protocol/send-ticket";
import { MAX_WAIT_MS, type TimerClock, withDeadline } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import {
	MAX_TEXT_CHARACTERS,
	SLACK_POST_MESSAGE_URL,
} from "../../outbox/renderers/slack-postmessage.ts";
import {
	type BrokerDateSample,
	type ClockReading,
	DIVERGENCE_MS,
	diverged,
	MAX_SKEW_MS,
	secondClock,
} from "../../outbox/scheduler-rules.ts";
import type { SendTicketStorage, StoredAttempt } from "../../outbox/ticket-storage.ts";
import { channelId, data, invalid, keys, slackTimestamp, text, tsKey } from "./validation.ts";

export const MAX_RECONCILE_PAGES = 8;
export const MAX_RECONCILE_PAGE_BYTES = 1_048_576;
const MAX_CURSOR_UNITS = 2_048;
/** The longest time from an attempt's fromMs to its untilMs. */
const MAX_WINDOW_MS = SEND_TICKET_TTL_MS + HOST_REQUEST_TIMEOUT_MS + 2 * MAX_SKEW_MS;
/** How far a clock that was set may have moved an equal attempt; a wrong time zone fits in. */
const DAY_MS = 86_400_000;

/** One native GET with the connected owner's user token; it rejects when no answer arrives. */
export type SlackHistoryReader = (
	read: { readonly accountId: string; readonly url: string; readonly maxBytes: number },
	signal: AbortSignal,
) => Promise<{
	readonly status: number;
	readonly body: Uint8Array;
	/** Slack's own time in the answer. */
	readonly date: BrokerDateSample;
}>;

export interface SlackReconcilePorts {
	readonly storage: SendTicketStorage;
	readonly read: SlackHistoryReader;
	readonly clock: TimerClock;
}

export interface SlackReconcileTarget {
	readonly outboxId: string;
	/** The hub's own account record; the owner's user id decides whose messages count. */
	readonly account: Pick<ChatAccount, "id" | "selfUserId">;
}

/**
 * Only "found" settles the attempt; nothing here allows a resend. "incomplete" can become another
 * answer, so the caller asks again for a while before it asks the owner for a new approval.
 */
export type SlackReconcileResult =
	| { readonly state: "found"; readonly channelId: string; readonly ts: string }
	| { readonly state: "not_found" }
	| { readonly state: "incomplete" };

const NOT_FOUND: SlackReconcileResult = Object.freeze({ state: "not_found" });
const INCOMPLETE: SlackReconcileResult = Object.freeze({ state: "incomplete" });

// What Slack may add to a plain text message. client_msg_id is left out on purpose: Slack's own
// apps set it on what a person types there, so such a message isn't this attempt.
const PLAIN_FIELDS: ReadonlySet<string> = new Set(
	(
		"type subtype ts user text thread_ts blocks team source_team user_team user_profile app_id " +
		"bot_id bot_profile parent_user_id reactions reply_count reply_users reply_users_count " +
		"latest_reply subscribed last_read is_locked pinned_to pinned_info"
	).split(" "),
);

interface Attempt {
	readonly id: string;
	readonly accountId: string;
	/** Both of the hub's clocks when the request was allowed. */
	readonly issued: ClockReading;
	readonly channelId: string;
	readonly threadTs: string | undefined;
	readonly broadcast: boolean;
	readonly text: string;
	readonly stored: string;
	/** The hub's time when Slack could have taken the request, widened by the largest clock error. */
	readonly fromMs: number;
	readonly untilMs: number;
}

const threadKey = (threadTs: string | undefined): bigint | undefined =>
	threadTs === undefined ? undefined : tsKey(threadTs);

const slackTime = (ms: number): string =>
	`${Math.floor(ms / 1_000)}.${String(ms % 1_000).padStart(3, "0")}000`;

// Slack stores a bare &, < or > escaped and keeps its own <...> forms. Text from anyone but the
// owner is escaped by the renderer already and stays as it is.
const storedForm = (sent: string): string =>
	sent
		.replace(/&(?!(?:amp|lt|gt);)/g, "&amp;")
		.replace(/<(?:[@#!]|https?:|mailto:)[^<>]*>|[<>]/g, (part) =>
			part === "<" ? "&lt;" : part === ">" ? "&gt;" : part,
		);

/** What a stored request asked Slack to post; undefined for any other request. */
function decodeAttempt(storage: SendTicketStorage, row: StoredAttempt): Attempt | undefined {
	const { accountId, issuedAt, issuedMonotonic, ticket } = storage.payload(row);
	if (ticket.url !== SLACK_POST_MESSAGE_URL) return undefined;
	const body = data(parseStrict(row.body));
	keys(body, ["channel", "thread_ts", "text", "unfurl_links", "unfurl_media", "reply_broadcast"]);
	const sent = text(body.text, MAX_TEXT_CHARACTERS * 2);
	return {
		id: row.id,
		accountId,
		issued: { wall: issuedAt, mono: issuedMonotonic },
		channelId: channelId(body.channel),
		threadTs: body.thread_ts === undefined ? undefined : slackTimestamp(body.thread_ts),
		broadcast: body.reply_broadcast === true,
		text: sent,
		stored: storedForm(sent),
		fromMs: Math.max(0, issuedAt - MAX_SKEW_MS),
		untilMs: ticket.exp + HOST_REQUEST_TIMEOUT_MS + MAX_SKEW_MS,
	};
}

function loadAttempt(storage: SendTicketStorage, outboxId: string, accountId: string): Attempt {
	try {
		return storage.read((tx) => {
			const row = storage.find(tx, "outbox_id", outboxId);
			const sent = row?.state === "UNKNOWN" ? decodeAttempt(storage, row) : undefined;
			return sent?.accountId === accountId ? sent : invalid();
		});
	} catch {
		return invalid();
	}
}

/**
 * Whether another attempt could have posted the same message: one message can't settle both. The
 * time between two attempts counts only if the hub's clock wasn't set since the other one.
 */
function hasTwin(storage: SendTicketStorage, sent: Attempt, now: ClockReading): boolean {
	const { wall } = sent.issued;
	return storage.read((tx) =>
		tx
			.all<{ id: string }>(
				// An attempt's id starts with the time it was issued.
				"SELECT id FROM main.native_send_attempts WHERE id BETWEEN ? AND ? AND id<>?",
				[newId(wall - DAY_MS), newId(wall + DAY_MS), sent.id],
			)
			.some(({ id }) => {
				const row = storage.find(tx, "id", id) ?? invalid();
				if (row.state === "FAILED" || row.state === "EXPIRED") return false;
				const other = decodeAttempt(storage, row);
				return (
					other?.channelId === sent.channelId &&
					threadKey(other.threadTs) === threadKey(sent.threadTs) &&
					other.stored === sent.stored &&
					(Math.abs(other.issued.wall - wall) <= MAX_WINDOW_MS || diverged(other.issued, now))
				);
			}),
	);
}

/**
 * Whether the hub's clock is close enough to Slack's now. The rest of MAX_SKEW_MS is what the clock
 * may have drifted since the attempt.
 */
function clocksAgree(now: ClockReading, date: BrokerDateSample, accountId: string): boolean {
	const slack = secondClock(date, now, accountId);
	const most = MAX_SKEW_MS - DIVERGENCE_MS;
	return slack !== undefined && now.wall - slack.low <= most && slack.high - now.wall <= most;
}

function pageUrl(sent: Attempt, cursor: string): string {
	const thread = sent.threadTs === undefined ? undefined : { ts: sent.threadTs };
	const query = new URLSearchParams({
		channel: sent.channelId,
		...thread,
		oldest: slackTime(sent.fromMs),
		latest: slackTime(sent.untilMs),
		inclusive: "true",
		limit: "100",
		...(cursor === "" ? {} : { cursor }),
	});
	return `https://slack.com/api/conversations.${thread ? "replies" : "history"}?${query}`;
}

function decodePage(body: Uint8Array): {
	readonly rows: readonly unknown[];
	readonly next: string;
} {
	if (body.byteLength > MAX_RECONCILE_PAGE_BYTES) invalid();
	const page = data(parseStrict(body));
	if (page.ok !== true || typeof page.has_more !== "boolean" || !Array.isArray(page.messages))
		invalid();
	const cursor =
		page.response_metadata === undefined ? undefined : data(page.response_metadata).next_cursor;
	const next = cursor === undefined ? "" : text(cursor, MAX_CURSOR_UNITS);
	const cut = page.is_limited !== undefined && page.is_limited !== false;
	if (cut || (page.has_more && next === "")) invalid();
	return { rows: page.messages, next };
}

function isPlain(row: Record<string, unknown>, sent: Attempt): boolean {
	return (
		row.subtype === (sent.broadcast ? "thread_broadcast" : undefined) &&
		Object.keys(row).every((key) => PLAIN_FIELDS.has(key)) &&
		(row.blocks === undefined ||
			(Array.isArray(row.blocks) && row.blocks.every((block) => data(block).type === "rich_text")))
	);
}

/** "own" is another message of the owner; "same" has the attempt's text but isn't surely it. */
function judge(
	raw: unknown,
	sent: Attempt,
	selfUserId: string,
): "other" | "own" | "same" | "exact" {
	const row = data(raw);
	if (row.type !== "message") invalid();
	const at = tsKey(slackTimestamp(row.ts));
	const thread = row.thread_ts === undefined ? at : tsKey(slackTimestamp(row.thread_ts));
	const wanted = threadKey(sent.threadTs);
	if (wanted !== undefined && thread !== wanted) invalid();
	// The thread's first message comes back whatever its time.
	if (at === wanted) return "other";
	if (at < tsKey(slackTime(sent.fromMs)) || at > tsKey(slackTime(sent.untilMs))) invalid();
	if (wanted === undefined && thread !== at) return "other";
	const same = row.text === sent.text || row.text === sent.stored;
	if (row.user !== selfUserId) return typeof row.user !== "string" && same ? "same" : "other";
	if (!same) return "own";
	return isPlain(row, sent) ? "exact" : "same";
}

async function scan(
	{ storage, read, clock }: SlackReconcilePorts,
	sent: Attempt,
	selfUserId: string,
	signal: AbortSignal,
): Promise<SlackReconcileResult> {
	const { accountId } = sent;
	const cursors = new Set<string>([""]);
	let cursor = "";
	let ts: string | undefined;
	let same = 0;
	let own = false;
	for (let count = 0; count < MAX_RECONCILE_PAGES; count++) {
		const answer = await read(
			{ accountId, url: pageUrl(sent, cursor), maxBytes: MAX_RECONCILE_PAGE_BYTES },
			signal,
		);
		signal.throwIfAborted();
		const now = { wall: clock.wallMs(), mono: clock.monotonicMs() };
		if (answer.status !== 200 || !clocksAgree(now, answer.date, accountId)) return INCOMPLETE;
		const page = decodePage(answer.body);
		for (const row of page.rows) {
			const verdict = judge(row, sent, selfUserId);
			if (verdict === "own") own = true;
			if (verdict === "same" || verdict === "exact") same++;
			if (verdict === "exact") ts = slackTimestamp(data(row).ts);
		}
		if (page.next === "") {
			if (same === 1 && ts !== undefined && !hasTwin(storage, sent, now))
				return Object.freeze({ state: "found", channelId: sent.channelId, ts });
			// Slack can store links, addresses and emoji in another form than the one sent, so
			// another message of the owner may still be this one. And if the clock was set or the
			// hub restarted since the attempt, the reading may have covered the wrong minutes.
			return same === 0 && !own && !diverged(sent.issued, now) ? NOT_FOUND : INCOMPLETE;
		}
		if (cursors.has(page.next)) return INCOMPLETE;
		cursors.add(page.next);
		cursor = page.next;
	}
	return INCOMPLETE;
}

/** Reads the owner's own history to learn whether an attempt without an answer was posted. */
export async function reconcileSlackSend(
	ports: SlackReconcilePorts,
	target: SlackReconcileTarget,
	signal?: AbortSignal,
): Promise<SlackReconcileResult> {
	const { id, selfUserId } = target.account;
	if (!ProviderId.safeParse(selfUserId).success) invalid();
	const sent = loadAttempt(ports.storage, target.outboxId, id);
	// Until then the request may still be on its way, so an empty history proves nothing.
	if (!(ports.clock.wallMs() > sent.untilMs)) return INCOMPLETE;
	const result = await withDeadline(
		ports.clock,
		MAX_WAIT_MS,
		(deadline) => scan(ports, sent, selfUserId, deadline),
		signal,
	);
	return result.ok ? result.value : INCOMPLETE;
}
