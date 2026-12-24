import type { Clock } from "../../kernel/clock.ts";
import { isMonoMs } from "../../outbox/scheduler-rules.ts";

/** Google's published price of each call the hub makes for a send, in quota units. */
export const GMAIL_UNITS: Readonly<{
	profile: number;
	list: number;
	message: number;
	thread: number;
	send: number;
}> = Object.freeze({ profile: 1, list: 5, message: 20, thread: 40, send: 100 });
/** For an account's reads, and as much again for its sends. */
export const GMAIL_UNITS_PER_MINUTE = 3_000;
/** Kept free for the reads that decide a waiting send. */
export const GMAIL_CLAIM_RESERVE_UNITS = 300;
const WINDOW_MS = 60_000;

export type GmailUnitLane = "claim" | "background";
/** One account's units per minute. Everything that reads the account has to share one of these. */
export interface GmailUnits {
	/** Takes the units now, or answers undefined. */
	reserve(accountId: string, lane: GmailUnitLane, units: number): object | undefined;
	/** Milliseconds until the same units would be free. */
	waitMs(accountId: string, lane: GmailUnitLane, units: number): number;
}
interface Spent {
	readonly at: number;
	readonly units: number;
}

/** Counts Gmail units per account over any 60 seconds of monotonic time. */
export class GmailUnitBudget implements GmailUnits {
	readonly #clock: Pick<Clock, "monotonicMs">;
	readonly #accounts = new Map<string, readonly Spent[]>();
	constructor(clock: Pick<Clock, "monotonicMs">) {
		this.#clock = clock;
	}
	#check(
		accountId: string,
		lane: GmailUnitLane,
		units: number,
	): { readonly now: number; readonly rows: readonly Spent[]; readonly wait: number } {
		const now = this.#clock.monotonicMs(),
			limit = GMAIL_UNITS_PER_MINUTE - (lane === "claim" ? 0 : GMAIL_CLAIM_RESERVE_UNITS);
		if (!isMonoMs(now) || !Number.isSafeInteger(units) || units < 1 || units > limit)
			throw new RangeError("Invalid Gmail unit request");
		const rows = (this.#accounts.get(accountId) ?? []).filter(({ at }) => at + WINDOW_MS > now);
		if (rows.length === 0) this.#accounts.delete(accountId);
		else this.#accounts.set(accountId, rows);
		let free = limit - rows.reduce((sum, row) => sum + row.units, 0),
			wait = 0;
		for (const row of rows) {
			if (free >= units) break;
			free += row.units;
			wait = Math.ceil(row.at + WINDOW_MS - now);
		}
		return { now, rows, wait };
	}
	reserve(accountId: string, lane: GmailUnitLane, units: number): object | undefined {
		const { now, rows, wait } = this.#check(accountId, lane, units);
		if (wait > 0) return undefined;
		const spent: Spent = Object.freeze({ at: now, units });
		this.#accounts.set(accountId, [...rows, spent]);
		return spent;
	}
	waitMs(accountId: string, lane: GmailUnitLane, units: number): number {
		return this.#check(accountId, lane, units).wait;
	}
}
