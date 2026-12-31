import {
	type BrokerDateSample,
	type ClockReading,
	DATE_RESOLUTION_MS,
	DIVERGENCE_MS,
} from "../../outbox/scheduler-rules.ts";

/** What may stay between Gmail's clock and the hub's after they were compared. */
const MARGIN_MS = 120_000;
/** Gmail's search can trail a send, so a look that begins earlier than this proves nothing. */
export const GMAIL_INDEX_DELAY_MS = 120_000;
/** One look never decides that a send didn't arrive. The next one begins at least this much later. */
export const GMAIL_SECOND_LOOK_MS = 180_000;
/** The pause after a look that ended nothing. It doubles up to the longest one. */
export const GMAIL_LOOK_AGAIN_MS = 30_000;
export const GMAIL_LONGEST_PAUSE_MS = 900_000;
/** Gmail stayed unreadable for a day of tries: the owner decides instead of waiting on. */
export const GMAIL_UNREADABLE_LIMIT_MS = 86_400_000;

/** What this run of the hub remembers of an uncertain send. */
export interface GmailLooks {
	/** When this run first saw the send. Its request had ended by then. */
	readonly seen: ClockReading;
	/** Whether an earlier run left it, so that only the wall clock can tell how old it is. */
	readonly isLeft: boolean;
	readonly pauseMs: number;
	/** When the first look began that counts and found nothing. */
	readonly emptyMono: number | undefined;
	/** The pause that the last look asked for, if Gmail couldn't be read then. */
	readonly failedMs: number;
	/** How long Gmail has been unreadable, counted in the pauses between the looks. */
	readonly unreadableMs: number;
}
export interface GmailNextLook {
	readonly looks: GmailLooks;
	/** Undefined once the owner has to decide. */
	readonly waitMs: number | undefined;
}

export const beginGmailLooks = (seen: ClockReading, isLeft: boolean): GmailLooks =>
	Object.freeze({
		seen,
		isLeft,
		pauseMs: GMAIL_LOOK_AGAIN_MS,
		emptyMono: undefined,
		failedMs: 0,
		unreadableMs: 0,
	});

const next = (looks: GmailLooks, waitMs: number | undefined): GmailNextLook =>
	Object.freeze({
		looks: Object.freeze(looks),
		waitMs: waitMs === undefined ? undefined : Math.min(GMAIL_LONGEST_PAUSE_MS, waitMs),
	});

/** After a look that says nothing about the send: the pauses grow. */
export const pauseGmailLooks = (looks: GmailLooks): GmailNextLook =>
	next({ ...looks, pauseMs: Math.min(GMAIL_LONGEST_PAUSE_MS, 2 * looks.pauseMs) }, looks.pauseMs);

/**
 * After a look that Gmail didn't answer in full. A day of them is one of tries: a computer that
 * slept in between, or a hub that wasn't ready, adds no more than the pause that was planned.
 */
export function failedGmailLook(looks: GmailLooks, retryInMs: number): GmailNextLook {
	const paused = pauseGmailLooks(looks),
		failedMs = Math.min(GMAIL_LONGEST_PAUSE_MS, Math.max(paused.waitMs ?? 0, retryInMs)),
		unreadableMs = looks.unreadableMs + looks.failedMs;
	return next(
		{ ...paused.looks, failedMs, unreadableMs },
		unreadableMs >= GMAIL_UNREADABLE_LIMIT_MS ? undefined : failedMs,
	);
}

/** After a complete look without a proof. Only the second one that counts ends the send. */
export function emptyGmailLook(
	looks: GmailLooks,
	/** Taken before the look's first search. */
	began: ClockReading,
	/** When the request ended, by the hub's wall clock. */
	endedBy: number,
): GmailNextLook {
	const { seen, isLeft, emptyMono } = looks,
		read = { ...looks, failedMs: 0, unreadableMs: 0 },
		age = Math.max(began.mono - seen.mono, isLeft ? began.wall - endedBy : 0);
	if (age < GMAIL_INDEX_DELAY_MS) return next(read, GMAIL_INDEX_DELAY_MS - age);
	if (emptyMono === undefined)
		return next({ ...read, emptyMono: began.mono }, GMAIL_SECOND_LOOK_MS);
	const left = emptyMono + GMAIL_SECOND_LOOK_MS - began.mono;
	return next(read, left > 0 ? left : undefined);
}

export interface GmailTimeWindow {
	readonly since: number;
	readonly until: number;
}
/**
 * The time in which Gmail can have dated the message, by Gmail's own clock, which one of its answers
 * shows. Undefined when the answer has no Date, or the hub's clock was set while it was under way.
 */
export function gmailSendWindow(
	{ dateMs, endedBy }: { readonly dateMs: number; readonly endedBy: number },
	seen: ClockReading,
	answer: BrokerDateSample | null,
): GmailTimeWindow | undefined {
	if (!answer) return undefined;
	const { requestWall, requestMono, responseWall, responseMono } = answer;
	if (Math.abs(responseWall - requestWall - (responseMono - requestMono)) > DIVERGENCE_MS)
		return undefined;
	const ahead = answer.dateMs + DATE_RESOLUTION_MS / 2 - (requestWall + responseWall) / 2,
		// The wall clock was set since the send, or the computer slept: both readings are possible.
		moved = responseWall - responseMono - (seen.wall - seen.mono);
	return Object.freeze({
		since: Math.floor(dateMs + ahead + Math.min(0, moved) - MARGIN_MS),
		until: Math.ceil(endedBy + ahead + Math.max(0, moved) + MARGIN_MS),
	});
}
