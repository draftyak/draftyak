import { id, integer } from "../../jobs/values.ts";
import type { Clock } from "../../kernel/clock.ts";

/** Google's published price of each read, in quota units. */
export const GMAIL_READ_UNITS: Readonly<{
	profile: number;
	history: number;
	list: number;
	metadata: number;
	thread: number;
	raw: number;
}> = Object.freeze({ profile: 1, history: 2, list: 5, metadata: 20, thread: 40, raw: 60 });
export const GMAIL_READ_UNITS_PER_MINUTE = 3_000;
export const GMAIL_MAX_CALL_UNITS = 100_000;

export type GmailReadLane = "claim" | "body" | "sync" | "background";

export interface GmailReadReservation {
	/** Replaces the estimate with what the call really cost. */
	settle(units: number): void;
}

interface Charge {
	readonly lane: GmailReadLane;
	readonly at: number;
	units: number;
	until: number;
}
interface Used {
	readonly claim: number;
	readonly other: number;
}

const MINUTE_MS = 60_000;
// How far each lane may fill a minute. The rest stays free for the lanes before it, so work in the
// background always leaves room for a whole page of changes.
const CEILING: Readonly<Record<GmailReadLane, number>> = Object.freeze({
	claim: GMAIL_READ_UNITS_PER_MINUTE,
	body: 2_700,
	sync: 2_400,
	background: 1_398,
});

// A call that cost more than a whole minute allows is paid off over the minutes that follow.
const span = (units: number): number => Math.ceil(units / GMAIL_READ_UNITS_PER_MINUTE) * MINUTE_MS;

function used(charges: readonly Charge[]): Used {
	let claim = 0;
	let other = 0;
	for (const charge of charges) {
		if (charge.lane === "claim") claim += charge.units;
		else other += charge.units;
	}
	return { claim, other };
}

function fits({ claim, other }: Used, lane: GmailReadLane, units: number): boolean {
	// Reads a due send is waiting for never wait for an oversized background call to be paid off.
	const total = claim + (lane === "claim" ? Math.min(other, CEILING.body) : other);
	return total === 0 || total + units <= CEILING[lane];
}

/**
 * Keeps each account's Gmail reads within the read half of its per-minute quota. The record is
 * process-local, so every reader of an account must share one instance.
 */
export class GmailReadBudget {
	readonly #clock: Clock;
	readonly #accounts = new Map<string, readonly Charge[]>();
	constructor(clock: Clock) {
		this.#clock = clock;
	}

	#current(accountId: string, now: number): readonly Charge[] {
		const charges = (this.#accounts.get(accountId) ?? []).filter((charge) => charge.until > now);
		if (charges.length === 0) this.#accounts.delete(accountId);
		else this.#accounts.set(accountId, charges);
		return charges;
	}

	reserve(accountId: string, lane: GmailReadLane, units: number): GmailReadReservation | undefined {
		const account = id(accountId);
		const cost = integer(units, 1, GMAIL_MAX_CALL_UNITS);
		const now = this.#clock.monotonicMs();
		const charges = this.#current(account, now);
		if (!fits(used(charges), lane, cost)) return undefined;
		const charge: Charge = { lane, at: now, units: cost, until: now + span(cost) };
		this.#accounts.set(account, [...charges, charge]);
		let open = true;
		return Object.freeze({
			settle: (actual: number): void => {
				if (!open) return;
				open = false;
				charge.units = integer(actual, 0, GMAIL_MAX_CALL_UNITS);
				charge.until = charge.at + span(charge.units);
			},
		});
	}

	/** Milliseconds until the same reservation would be accepted; 0 when it already would be. */
	waitMs(accountId: string, lane: GmailReadLane, units: number): number {
		const cost = integer(units, 1, GMAIL_MAX_CALL_UNITS);
		const now = this.#clock.monotonicMs();
		const charges = this.#current(id(accountId), now).toSorted((a, b) => a.until - b.until);
		if (fits(used(charges), lane, cost)) return 0;
		for (const [index, charge] of charges.entries()) {
			if (charges[index + 1]?.until === charge.until) continue;
			if (fits(used(charges.slice(index + 1)), lane, cost)) return Math.ceil(charge.until - now);
		}
		return 0;
	}
}

const budgets = new WeakMap<object, GmailReadBudget>();
/** The one budget of a session's store, for everything that reads its mailboxes. */
export function sharedGmailReadBudget(store: object, clock: Clock): GmailReadBudget {
	const shared = budgets.get(store) ?? new GmailReadBudget(clock);
	budgets.set(store, shared);
	return shared;
}
