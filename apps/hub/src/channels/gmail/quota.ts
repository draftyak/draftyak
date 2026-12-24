import type { Clock } from "../../kernel/clock.ts";
import { isMonoMs, isWallMs, PACING_MS } from "../../outbox/scheduler-rules.ts";

export const GMAIL_UNITS_PER_MINUTE = 3_000;
/** Kept free for the reads that decide a waiting send. */
export const GMAIL_CLAIM_RESERVE_UNITS = 300;
export const GMAIL_SEND_UNITS = 100;
const WINDOW_MS = 60_000;
const MERGE_MS = 1_000;
const MAX_TRACKED = 1_024;

/** Reads share one budget and sends have their own. */
export type GmailUnitUse = "claim" | "background" | "send";
export type GmailUnitGrant =
	| { readonly ok: true }
	| { readonly ok: false; readonly retryInMs: number };
interface Spent {
	readonly start: number;
	readonly at: number;
	readonly units: number;
}

const GRANTED: GmailUnitGrant = Object.freeze({ ok: true });

/** Counts Gmail units per account over any 60 seconds of monotonic time. */
export class GmailUnitBudget {
	readonly #clock: Pick<Clock, "monotonicMs">;
	readonly #limit: number;
	readonly #reserve: number;
	readonly #spent = new Map<string, readonly Spent[]>();

	constructor(
		clock: Pick<Clock, "monotonicMs">,
		limit: number = GMAIL_UNITS_PER_MINUTE,
		reserve: number = Math.min(GMAIL_CLAIM_RESERVE_UNITS, limit - 1),
	) {
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > GMAIL_UNITS_PER_MINUTE ||
			!Number.isSafeInteger(reserve) ||
			reserve < 0 ||
			reserve >= limit
		)
			throw new RangeError("Invalid Gmail unit budget");
		this.#clock = clock;
		this.#limit = limit;
		this.#reserve = reserve;
	}

	/** Takes the units now or says how long the oldest ones still count. */
	take(accountId: string, units: number, use: GmailUnitUse): GmailUnitGrant {
		const now = this.#clock.monotonicMs();
		if (!isMonoMs(now) || !Number.isSafeInteger(units) || units < 1 || units > this.#limit)
			throw new RangeError("Invalid Gmail unit request");
		const key = `${use === "send" ? "send" : "read"}:${accountId}`,
			rows = (this.#spent.get(key) ?? []).filter((row) => row.at + WINDOW_MS > now),
			limit = use === "background" ? this.#limit - this.#reserve : this.#limit;
		let free = limit - rows.reduce((sum, row) => sum + row.units, 0);
		if (units > free) {
			this.#spent.set(key, rows);
			for (const row of rows) {
				free += row.units;
				if (free >= units)
					return Object.freeze({ ok: false, retryInMs: Math.ceil(row.at + WINDOW_MS - now) });
			}
			return Object.freeze({ ok: false, retryInMs: WINDOW_MS });
		}
		const last = rows.at(-1);
		if (last && now - last.start < MERGE_MS)
			rows[rows.length - 1] = { start: last.start, at: now, units: last.units + units };
		else rows.push({ start: now, at: now, units });
		this.#spent.set(key, rows);
		if (this.#spent.size > MAX_TRACKED) this.#forget(now);
		return GRANTED;
	}
	#forget(now: number): void {
		for (const [key, rows] of this.#spent)
			if (!rows.some((row) => row.at + WINDOW_MS > now)) this.#spent.delete(key);
	}
}

/**
 * Keeps one account's sends at least two seconds apart. After a restart the first send waits for
 * the newest stored one, because the monotonic clock starts again.
 */
export class GmailPacing {
	readonly #clock: Clock;
	readonly #lastActivity: (accountId: string) => number | undefined;
	readonly #release = new Map<string, number>();

	constructor(clock: Clock, lastActivity: (accountId: string) => number | undefined) {
		this.#clock = clock;
		this.#lastActivity = lastActivity;
	}

	/** Usable as the scheduler's pacing release for the account's key. */
	releaseMono(accountId: string): number {
		const known = this.#release.get(accountId);
		if (known !== undefined) return known;
		const wall = this.#clock.wallMs(),
			mono = this.#clock.monotonicMs();
		if (!isWallMs(wall) || !isMonoMs(mono)) throw new RangeError("Clock unavailable");
		const last = this.#lastActivity(accountId),
			// A stored time ahead of the clock waits the whole gap and never longer.
			left =
				last === undefined
					? 0
					: Math.min(PACING_MS.email, Math.max(0, last + PACING_MS.email - wall)),
			release = mono + left;
		this.#release.set(accountId, release);
		return release;
	}
	/** Call when a request starts and again when it ends. */
	touch(accountId: string): void {
		const mono = this.#clock.monotonicMs();
		if (!isMonoMs(mono)) throw new RangeError("Clock unavailable");
		this.#release.set(
			accountId,
			Math.max(this.#release.get(accountId) ?? 0, mono + PACING_MS.email),
		);
	}
	waitMs(accountId: string): number {
		return Math.max(0, Math.ceil(this.releaseMono(accountId) - this.#clock.monotonicMs()));
	}
}
