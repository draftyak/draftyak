import { describe, expect, it } from "vitest";
import {
	beginGmailLooks,
	emptyGmailLook,
	failedGmailLook,
	GMAIL_INDEX_DELAY_MS,
	GMAIL_LONGEST_PAUSE_MS,
	GMAIL_LOOK_AGAIN_MS,
	GMAIL_SECOND_LOOK_MS,
	GMAIL_UNREADABLE_LIMIT_MS,
	type GmailLooks,
	type GmailNextLook,
	gmailSendWindow,
	pauseGmailLooks,
} from "../../src/channels/gmail/look-rules.ts";
import { observe } from "../outbox/scheduler-fixture.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const WALL = 1_800_000_000_000;
const SEEN = { wall: WALL, mono: 5_000 };
const at = (monoMs: number, wallMs = monoMs) => ({
	wall: SEEN.wall + wallMs,
	mono: SEEN.mono + monoMs,
});

describe("the time in which Gmail can have dated a message", () => {
	/** A send at WALL that took two seconds, looked for later, on a hub whose clock is off. */
	const window = ({
		aheadMs = 0,
		laterMs = 10 * SECOND,
		setMs = 0,
		sleptMs = 0,
		tookMs = 200,
	} = {}) => {
		const asked = at(laterMs - sleptMs, laterMs + setMs),
			answered = { wall: asked.wall + tookMs, mono: asked.mono + tookMs },
			// Gmail's own clock isn't set and doesn't sleep.
			gmail = WALL + aheadMs + laterMs + tookMs / 2;
		return gmailSendWindow(
			{ dateMs: WALL, endedBy: WALL + 2 * SECOND },
			SEEN,
			observe(gmail, {
				requestWall: asked.wall,
				requestMono: asked.mono,
				responseWall: answered.wall,
				responseMono: answered.mono,
			}),
		);
	};

	it.each([
		["the clocks agree", {}],
		["Gmail is 90 seconds ahead", { aheadMs: 90 * SECOND }],
		["Gmail is 3 minutes ahead", { aheadMs: 3 * MINUTE }],
		["Gmail is 3 minutes behind", { aheadMs: -3 * MINUTE }],
		["Gmail is a day ahead", { aheadMs: 24 * HOUR }],
		["Gmail is a day behind", { aheadMs: -24 * HOUR }],
		["the look comes hours later", { aheadMs: 3 * MINUTE, laterMs: 7 * HOUR }],
		["the answer takes fifteen seconds", { aheadMs: -3 * MINUTE, tookMs: 15 * SECOND }],
		["the clock was set forward since", { setMs: 3 * MINUTE }],
		["the clock was set back since", { setMs: -3 * MINUTE }],
		["a wrong clock was set right since", { aheadMs: 3 * MINUTE, setMs: 3 * MINUTE }],
		["the computer slept since", { laterMs: 9 * HOUR, sleptMs: 8 * HOUR }],
	])("holds the message when %s", (_name, change) => {
		const { since = 0, until = 0 } = window(change) ?? {},
			sentAt = WALL + ("aheadMs" in change ? change.aheadMs : 0);
		expect(since).toBeLessThanOrEqual(sentAt - MINUTE);
		expect(until).toBeGreaterThanOrEqual(sentAt + 2 * SECOND + MINUTE);
	});

	it("is no wider than the margin on both sides while the clocks run on", () => {
		const { since = 0, until = 0 } = window({ aheadMs: 3 * MINUTE }) ?? {};
		expect(until - since).toBeLessThanOrEqual(4 * MINUTE + 3 * SECOND);
	});

	it("isn't known without a Date, or when the clock was set during the answer", () => {
		const send = { dateMs: WALL, endedBy: WALL },
			times = {
				requestWall: WALL,
				requestMono: 5_000,
				responseWall: WALL + 100,
				responseMono: 5_100,
			};
		expect(gmailSendWindow(send, SEEN, null)).toBeUndefined();
		expect(gmailSendWindow(send, SEEN, observe(WALL, times))).toBeDefined();
		for (const setMs of [3 * MINUTE, -3 * MINUTE]) {
			const responseWall = times.responseWall + setMs;
			expect(gmailSendWindow(send, SEEN, observe(WALL, { ...times, responseWall }))).toBe(
				undefined,
			);
		}
	});
});

describe("a complete look without a proof", () => {
	/** Looks that each begin when the last one said, or later by what is given. */
	function follow(
		looks: GmailLooks,
		steps: readonly { readonly lateMs?: number; readonly setMs?: number }[] = [],
		endedBy = SEEN.wall,
	): number[] {
		const begun: number[] = [];
		let mono = 0,
			set = 0,
			next: GmailNextLook = { looks, waitMs: 0 };
		for (let turn = 0; next.waitMs !== undefined; turn++) {
			if (turn > 20) throw new Error("DYTEST never ends");
			mono += next.waitMs + (steps[turn]?.lateMs ?? 0);
			set += steps[turn]?.setMs ?? 0;
			begun.push(mono);
			next = emptyGmailLook(next.looks, at(mono, mono + set), endedBy);
		}
		return begun;
	}

	it("ends a send only the second time that it counts", () => {
		expect(follow(beginGmailLooks(SEEN, false))).toEqual([
			0,
			GMAIL_INDEX_DELAY_MS,
			GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS,
		]);
	});

	it.each([
		["set forward by three minutes", 3 * MINUTE],
		["set forward by a day", 24 * HOUR],
		["set back by five hours", -5 * HOUR],
	])("counts by the time that passed when the clock is %s", (_name, setMs) => {
		expect(follow(beginGmailLooks(SEEN, false), [{}, { setMs }])).toEqual([
			0,
			GMAIL_INDEX_DELAY_MS,
			GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS,
		]);
	});

	it("goes by the wall clock for what an earlier run left, and still needs two", () => {
		const left = beginGmailLooks(SEEN, true);
		expect(follow(left, [], SEEN.wall - HOUR)).toEqual([0, GMAIL_SECOND_LOOK_MS]);
		expect(follow(left, [], SEEN.wall - 30 * SECOND)).toEqual([
			0,
			90 * SECOND,
			90 * SECOND + GMAIL_SECOND_LOOK_MS,
		]);
		// A clock that was set back makes the send look as if it lay ahead.
		expect(follow(left, [], SEEN.wall + 5 * HOUR)).toEqual([
			0,
			GMAIL_INDEX_DELAY_MS,
			GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS,
		]);
	});

	it("doesn't count when it began too early, however late it ends", () => {
		const { looks, waitMs } = emptyGmailLook(
			beginGmailLooks(SEEN, false),
			at(GMAIL_INDEX_DELAY_MS - 1),
			SEEN.wall,
		);
		expect(looks.emptyMono).toBeUndefined();
		expect(waitMs).toBe(1);
	});

	it("keeps the first one that counted when Gmail can't be read in between", () => {
		const first = emptyGmailLook(beginGmailLooks(SEEN, false), at(GMAIL_INDEX_DELAY_MS), SEEN.wall),
			failed = failedGmailLook(first.looks, 0),
			early = emptyGmailLook(failed.looks, at(GMAIL_INDEX_DELAY_MS + MINUTE), SEEN.wall);
		expect(early.waitMs).toBe(GMAIL_SECOND_LOOK_MS - MINUTE);
		expect(
			emptyGmailLook(early.looks, at(GMAIL_INDEX_DELAY_MS + GMAIL_SECOND_LOOK_MS), SEEN.wall)
				.waitMs,
		).toBeUndefined();
	});
});

describe("a look that Gmail didn't answer in full", () => {
	it("makes the pauses grow up to the longest one, and no longer whatever Gmail says", () => {
		const pauses: (number | undefined)[] = [];
		let looks = beginGmailLooks(SEEN, false);
		for (let turn = 0; turn < 7; turn++) {
			const next = failedGmailLook(looks, 0);
			pauses.push(next.waitMs);
			looks = next.looks;
		}
		expect(pauses).toEqual([
			...[1, 2, 4, 8, 16].map((n) => n * GMAIL_LOOK_AGAIN_MS),
			GMAIL_LONGEST_PAUSE_MS,
			GMAIL_LONGEST_PAUSE_MS,
		]);
		const fresh = beginGmailLooks(SEEN, false);
		expect(failedGmailLook(fresh, 5 * MINUTE).waitMs).toBe(5 * MINUTE);
		expect(failedGmailLook(fresh, Number.POSITIVE_INFINITY).waitMs).toBe(GMAIL_LONGEST_PAUSE_MS);
		expect(pauseGmailLooks(fresh).waitMs).toBe(GMAIL_LOOK_AGAIN_MS);
	});

	it("leaves the send to the owner after a day of planned pauses", () => {
		let looks = beginGmailLooks(SEEN, false),
			planned = 0,
			turns = 0;
		for (;;) {
			const next = failedGmailLook(looks, 0);
			turns++;
			if (next.waitMs === undefined) break;
			planned += next.waitMs;
			looks = next.looks;
		}
		expect(planned).toBeGreaterThanOrEqual(GMAIL_UNREADABLE_LIMIT_MS);
		expect(planned).toBeLessThan(GMAIL_UNREADABLE_LIMIT_MS + GMAIL_LONGEST_PAUSE_MS);
		expect(turns).toBeGreaterThan(90);
	});

	it("starts that day again once Gmail could be read", () => {
		let looks = beginGmailLooks(SEEN, false);
		for (let turn = 0; turn < 50; turn++) ({ looks } = failedGmailLook(looks, 0));
		expect(looks.unreadableMs).toBeGreaterThan(HOUR);
		expect(emptyGmailLook(looks, at(0), SEEN.wall).looks).toMatchObject({
			unreadableMs: 0,
			failedMs: 0,
		});
	});
});
