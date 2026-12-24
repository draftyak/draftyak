import { parseSlackRetryAfter } from "../../outbox/classifiers/slack.ts";
import { boolean, channelId, data, integer, invalid, keys } from "./validation.ts";

export type SlackReadMethod =
	| "apps.connections.open"
	| "auth.test"
	| "conversations.history"
	| "conversations.info"
	| "conversations.replies"
	| "users.conversations"
	| "users.info";
type Allowance = "auth" | "tier3";

/** Stored per account; every time is the hub's wall clock in milliseconds. */
export interface SlackReadFacts {
	/** When the allowance that a tier's methods share is full again. */
	readonly fullAt: Readonly<Partial<Record<Allowance, number>>>;
	/** When a method that Slack refused with a 429 may be called again. */
	readonly heldUntil: Readonly<Partial<Record<SlackReadMethod, number>>>;
}
export type SlackReadDecision =
	/** Store `facts` before the call goes out, in the transaction that read the old ones. */
	| { readonly state: "run"; readonly facts: SlackReadFacts }
	/** Ask again at `until`. */
	| { readonly state: "wait"; readonly until: number };

export interface SlackConversationReads {
	readonly channelId: string;
	/** A direct message or a group direct message. */
	readonly direct: boolean;
	/** The newest message the hub knows of. */
	readonly lastMessageAt: number | null;
	/** When a read last started, whatever came of it. */
	readonly triedAt: number | null;
	/** When the last read that was stored completely started; one that was cut off doesn't count. */
	readonly readAt: number | null;
}
export interface SlackReadPlan {
	/** Channel ids that are due, the one to read next first. */
	readonly due: readonly string[];
	/** When the next of the others is due; null when there is none. */
	readonly nextAt: number | null;
	/** How far behind Slack the hub can be: the age of the oldest complete read, null if unknown. */
	readonly delayMs: number | null;
}

/** What a newly connected account starts with. */
export const NO_SLACK_READS: SlackReadFacts = Object.freeze({
	fullAt: Object.freeze({}),
	heldUntil: Object.freeze({}),
});

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MIN_HOLD_MS = 1_000;
const MAX_HOLD_MS = 900_000;
const MAX_TIME_MS = 8_640_000_000_000_000;
// conversations.info, then conversations.history or conversations.replies.
const READS_PER_CHECK = 2;
// The floors Slack publishes for an app its owner made. It counts each method on its own, so one
// allowance for all methods of a tier stays below them.
const CALLS_PER_MINUTE: Readonly<Record<Allowance, number>> = Object.freeze({
	auth: 100,
	tier3: 50,
});
const ALLOWANCES: Readonly<Record<SlackReadMethod, Allowance>> = Object.freeze({
	"apps.connections.open": "tier3",
	"auth.test": "auth",
	"conversations.history": "tier3",
	"conversations.info": "tier3",
	"conversations.replies": "tier3",
	"users.conversations": "tier3",
	"users.info": "tier3",
});
// How old the last read may get, for conversations with and without a message in the last day.
const READ_EVERY_MS = Object.freeze({
	direct: Object.freeze({ active: 30_000, quiet: 120_000 }),
	channel: Object.freeze({ active: 120_000, quiet: 900_000 }),
});

function times<Name extends string>(
	value: unknown,
	names: Readonly<Record<Name, unknown>>,
): Readonly<Partial<Record<Name, number>>> {
	const row = data(value);
	keys(row, Object.keys(names));
	for (const at of Object.values(row)) integer(at);
	return row as Readonly<Partial<Record<Name, number>>>;
}

function readFacts(value: unknown): SlackReadFacts {
	const row = data(value);
	keys(row, ["fullAt", "heldUntil"]);
	return {
		fullAt: times(row.fullAt, CALLS_PER_MINUTE),
		heldUntil: times(row.heldUntil, ALLOWANCES),
	};
}

function freezeFacts({ fullAt, heldUntil }: SlackReadFacts): SlackReadFacts {
	return Object.freeze({
		fullAt: Object.freeze({ ...fullAt }),
		heldUntil: Object.freeze({ ...heldUntil }),
	});
}

function allowanceOf(method: SlackReadMethod): Allowance {
	return Object.hasOwn(ALLOWANCES, method) ? ALLOWANCES[method] : invalid();
}

function decide(
	stored: SlackReadFacts,
	method: SlackReadMethod,
	reserved: (untilMs: number) => number,
	at: number,
): SlackReadDecision {
	const now = integer(at, MAX_TIME_MS);
	const { fullAt, heldUntil } = readFacts(stored);
	const allowance = allowanceOf(method);
	const wait = (ms: number): SlackReadDecision => Object.freeze({ state: "wait", until: now + ms });

	const held = (heldUntil[method] ?? 0) - now;
	// A stored time beyond its maximum means the clock was set back: one call then replaces it.
	if (held > 0 && held <= MAX_HOLD_MS) return wait(held);

	// The burst and a minute of refills together stay within the limit.
	const burst = CALLS_PER_MINUTE[allowance] / 10;
	const everyMs = Math.ceil(MINUTE_MS / (CALLS_PER_MINUTE[allowance] - burst));
	const spanMs = burst * everyMs;
	const mostMs = (burst - 1 - Math.min(burst, reserved(now + spanMs))) * everyMs;
	const aheadMs = (fullAt[allowance] ?? 0) - now;
	const usedMs = Math.max(0, aheadMs > spanMs ? mostMs : aheadMs);
	if (usedMs > mostMs) return wait(usedMs - mostMs);
	const { [method]: _ended, ...holds } = heldUntil;
	return Object.freeze({
		state: "run",
		facts: freezeFacts({
			fullAt: { ...fullAt, [allowance]: now + usedMs + everyMs },
			heldUntil: holds,
		}),
	});
}

/** A read that a send waits for. It may use the room that syncing leaves free. */
export function admitSlackCheck(
	stored: SlackReadFacts,
	method: SlackReadMethod,
	now: number,
): SlackReadDecision {
	return decide(stored, method, () => 0, now);
}

/**
 * A read for syncing. It waits while a send check is due, and leaves room for the checks due in the
 * next seconds and for one that nobody planned. `checksDueAt` says when each unfinished check is
 * tried next. Unless Slack refuses a call, none of these starts later than it would without syncing.
 */
export function admitSlackSync(
	stored: SlackReadFacts,
	method: SlackReadMethod,
	checksDueAt: readonly number[],
	now: number,
): SlackReadDecision {
	if (!Array.isArray(checksDueAt)) invalid();
	const due = checksDueAt.map((at) => integer(at));
	const reserved = (untilMs: number): number =>
		due.some((at) => at <= now)
			? Number.POSITIVE_INFINITY
			: READS_PER_CHECK * (due.filter((at) => at <= untilMs).length + 1);
	return decide(stored, method, reserved, now);
}

/**
 * What to store after Slack refused `method` with a 429. `retryAfter` is the header that the hub's
 * own connection received: a value from a plugin could hold back a send.
 */
export function holdSlackMethod(
	stored: SlackReadFacts,
	method: SlackReadMethod,
	retryAfter: unknown,
	at: number,
): SlackReadFacts {
	const now = integer(at, MAX_TIME_MS);
	const { fullAt, heldUntil } = readFacts(stored);
	allowanceOf(method);
	const asked = parseSlackRetryAfter(retryAfter, now) ?? MINUTE_MS;
	const until = now + Math.min(MAX_HOLD_MS, Math.max(MIN_HOLD_MS, asked));
	const last = heldUntil[method] ?? 0;
	// Two calls can be refused at once: the shorter answer doesn't end the longer hold.
	const kept = last > until && last - now <= MAX_HOLD_MS ? last : until;
	return freezeFacts({ fullAt, heldUntil: { ...heldUntil, [method]: kept } });
}

/** Lists what to read next: the furthest past its interval first, so nothing waits forever. */
export function planSlackReads(
	conversations: readonly SlackConversationReads[],
	at: number,
): SlackReadPlan {
	const now = integer(at, MAX_TIME_MS);
	const past = (value: unknown): number | null => {
		const time = value === null ? null : integer(value);
		return time !== null && time <= now ? time : null;
	};
	const rows = conversations.map((row) => {
		const direct = boolean(row.direct);
		const messageAt = row.lastMessageAt === null ? 0 : integer(row.lastMessageAt);
		const triedAt = past(row.triedAt);
		const every = READ_EVERY_MS[direct ? "direct" : "channel"];
		const everyMs = now - messageAt < DAY_MS ? every.active : every.quiet;
		return {
			id: channelId(row.channelId),
			direct,
			messageAt,
			readAt: past(row.readAt),
			dueAt: triedAt === null ? now : triedAt + everyMs,
			overdue: triedAt === null ? Number.MAX_SAFE_INTEGER : (now - triedAt) / everyMs,
		};
	});
	const due = rows
		.filter((row) => row.dueAt <= now)
		.sort(
			(a, b) =>
				b.overdue - a.overdue ||
				Number(b.direct) - Number(a.direct) ||
				b.messageAt - a.messageAt ||
				(a.id < b.id ? -1 : 1),
		);
	let nextAt: number | null = null;
	let oldest: number | null = rows.length === 0 ? null : now;
	for (const row of rows) {
		if (row.dueAt > now) nextAt = Math.min(nextAt ?? row.dueAt, row.dueAt);
		oldest = oldest === null || row.readAt === null ? null : Math.min(oldest, row.readAt);
	}
	return Object.freeze({
		due: Object.freeze(due.map(({ id }) => id)),
		nextAt,
		delayMs: oldest === null ? null : now - oldest,
	});
}
