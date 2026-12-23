import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { McpScope } from "@draftyak/protocol/mcp/scopes";
import { UtcMs } from "@draftyak/protocol/scalars";
import { type Clock, systemClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
type Limit = "perMinute" | "perDay" | "denialsToPause" | "pauseMs" | "entries";
/** Hub-wide: a stranger's requests use them up too, so per-caller limits belong in front. */
export const CONSENT_LIMITS: Readonly<Record<Limit, number>> = Object.freeze({
	perMinute: 3,
	perDay: 20,
	denialsToPause: 5,
	pauseMs: 15 * MINUTE_MS,
	entries: 256,
});
const UNTICKED: readonly McpScope[] = ["inbox:organize"];
const CODES: readonly string[] = Array.from({ length: 100 }, (_, n) => String(n).padStart(2, "0"));

/**
 * What the client and its browser claim. Only the name and user agent are cut and cleaned for
 * showing. The client ID is as given, and the host is whole, because its end says whose it is.
 */
export interface ConsentFacts {
	readonly clientId: string;
	readonly clientName: string;
	readonly redirectHost: string;
	/** Every registered redirect is loopback, so any program on that computer could be asking. */
	readonly loopbackOnly: boolean;
	readonly scopes: readonly McpScope[];
	readonly requesterIp: string | null;
	readonly userAgent: string | null;
}

/** The desktop's record, never with the code: the owner reads that off the page and types it. */
export interface ConsentRequest extends ConsentFacts {
	readonly id: string;
	/** Ticked at first. The others wait for the owner to choose them. */
	readonly preselected: readonly McpScope[];
	readonly requestedAt: number;
	readonly expiresAt: number;
}

export interface ConsentCounts {
	/** When each request of the past day reached the owner, in UTC milliseconds. */
	readonly requests: readonly number[];
	readonly denialsInARow: number;
	readonly pausedUntil: number;
}
/** Where the counts live, so a store can keep them over a restart. */
export interface ConsentCounters {
	read(): ConsentCounts;
	write(counts: ConsentCounts): void;
}
/** Starts from nothing at every restart. */
export function memoryConsentCounters(): ConsentCounters {
	let counts: ConsentCounts = { requests: [], denialsInARow: 0, pausedUntil: 0 };
	return {
		read: () => counts,
		write: (next) => {
			counts = next;
		},
	};
}

export interface ConsentDecision {
	readonly __consentDecision: never;
}
export interface ConsentGrant {
	readonly owner: string;
	readonly grantId: string;
}
export interface ConsentApproval {
	readonly id: string;
	/** As the owner typed it. */
	readonly code: string;
	readonly scopes: readonly McpScope[];
	/** Stores the grant. Called only when the code and scopes are right. */
	readonly grant: () => ConsentGrant;
}
type ConsentAnswer = ConsentApproval | { readonly id: string };
export class ConsentDecisionError extends Error {
	readonly code = "INVALID_CONSENT_DECISION";
	constructor() {
		super("Invalid consent decision");
	}
}

/** Held by whatever verifies the desktop's signed answer. Only its decisions count, once each. */
export class ConsentDecisions {
	readonly #answers = new WeakMap<ConsentDecision, ConsentAnswer>();

	approve({ id, code, scopes, grant }: ConsentApproval): ConsentDecision {
		return this.#make({ id, code, scopes: [...scopes], grant });
	}

	deny(id: string): ConsentDecision {
		return this.#make({ id });
	}

	take(decision: ConsentDecision): ConsentAnswer {
		const answer = this.#answers.get(decision);
		if (answer === undefined) throw new ConsentDecisionError();
		this.#answers.delete(decision);
		return answer;
	}

	#make(answer: ConsentAnswer): ConsentDecision {
		const decision: ConsentDecision = Object.freeze(Object.create(null));
		this.#answers.set(decision, answer);
		return decision;
	}
}

interface Pending {
	readonly state: "pending";
	readonly csrf: string;
	readonly code: string;
	readonly request: ConsentRequest;
}
interface Approved extends ConsentGrant {
	readonly state: "approved";
	readonly csrf: string;
	readonly scopes: readonly McpScope[];
}
interface Ended {
	readonly state: "denied" | "refused";
	readonly csrf: string;
}
interface Gone {
	readonly state: "gone";
}
/** What the public page may know. Refused: over the limits, or paused after denials. */
export type ConsentView =
	| Pending
	| Ended
	| Gone
	| { readonly state: "approved"; readonly csrf: string };
export type ConsentOutcome =
	| Omit<Approved, "csrf">
	| { readonly state: "pending" | Ended["state"] };

interface Entry {
	readonly expiresAt: number;
	readonly deadline: number;
	held: Pending | Approved | Ended;
	/** Handed over. The entry stays, so that reloading the page can't ask the owner again. */
	taken: boolean;
}
const GONE: Gone = Object.freeze({ state: "gone" });
function viewOf({ held, taken }: Entry): ConsentView {
	if (taken) return GONE;
	return held.state === "approved" ? { state: held.state, csrf: held.csrf } : held;
}
const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
function same(expected: string, given: string): boolean {
	const [a, b] = [Buffer.from(expected), Buffer.from(given)];
	return a.length === b.length && timingSafeEqual(a, b);
}

export interface ConsentStateOptions {
	readonly decisions: ConsentDecisions;
	readonly counters: ConsentCounters;
	/**
	 * Tells the paired desktops that a request waits, by its id alone. Throws only if none of them
	 * was told: the request is then forgotten and does not count.
	 */
	readonly announce: (id: string) => void;
	readonly clock?: Clock;
}

/** One entry per provider interaction, in memory and for as long as the interaction lasts. */
export class ConsentState {
	readonly #entries = new Map<string, Entry>();
	readonly #decisions: ConsentDecisions;
	readonly #counters: ConsentCounters;
	readonly #announce: (id: string) => void;
	readonly #clock: Clock;

	constructor(options: ConsentStateOptions) {
		this.#decisions = options.decisions;
		this.#counters = options.counters;
		this.#announce = options.announce;
		this.#clock = options.clock ?? systemClock;
	}

	view(uid: string): ConsentView | undefined {
		this.#sweep();
		const entry = this.#entries.get(uid);
		return entry && viewOf(entry);
	}

	/** Asks the owner, or refuses over the limits. A reload neither asks nor counts again. */
	open(uid: string, expiresAt: number, facts: ConsentFacts): ConsentView {
		const { wall, mono } = this.#sweep();
		const known = this.#entries.get(uid);
		if (known) return viewOf(known);
		if (!(expiresAt > wall)) return GONE;
		const csrf = randomBytes(32).toString("base64url");
		const refused: Ended = Object.freeze({ state: "refused", csrf });
		if (this.#entries.size >= CONSENT_LIMITS.entries && !this.#dropRefused()) return refused;
		const code = this.#freeCode();
		const counts = this.#counts(wall);
		const held =
			code !== undefined && this.#admit(counts, wall)
				? asked(csrf, code, facts, { requestedAt: wall, expiresAt })
				: refused;
		this.#entries.set(uid, { expiresAt, deadline: mono + expiresAt - wall, held, taken: false });
		if (held.state === "pending") {
			try {
				this.#announce(held.request.id);
			} catch (error) {
				// Nobody was asked, so it does not use up the limits either.
				this.#entries.delete(uid);
				this.#counters.write(counts);
				throw error;
			}
		}
		return held;
	}

	/** The desktop's record of a request that still waits. */
	pending(id: string): ConsentRequest | undefined {
		return this.#waiting(id)?.held.request;
	}

	/**
	 * A wrong code or scope ends the request for good, as a denial does. Undefined when the request
	 * no longer waits. Unless this returns "approved", a grant stored on the way is of no use.
	 */
	decide(decision: ConsentDecision): "approved" | "denied" | undefined {
		const answer = this.#decisions.take(decision);
		const waiting = this.#waiting(answer.id);
		if (waiting === undefined) return undefined;
		const { entry, held } = waiting;
		const { csrf, request } = held;
		if (!("grant" in answer) || !fits(held, answer)) {
			// Ended before it is counted: a failing counter must not leave the code open to another try.
			entry.held = Object.freeze({ state: "denied", csrf });
			this.#countDenial(this.#wall());
			return "denied";
		}
		const { owner, grantId } = answer.grant();
		if (this.#waiting(answer.id)?.entry !== entry) return undefined;
		this.#counters.write({ ...this.#counts(this.#wall()), denialsInARow: 0 });
		const scopes = Object.freeze(request.scopes.filter((scope) => answer.scopes.includes(scope)));
		entry.held = Object.freeze({ state: "approved", csrf, owner, grantId, scopes });
		return "approved";
	}

	/** Undefined unless the token is the one this interaction's page was given. */
	status(uid: string, csrf: string | undefined): Exclude<ConsentView, Gone>["state"] | undefined {
		this.#sweep();
		const entry = this.#entries.get(uid);
		if (entry === undefined || entry.taken || csrf === undefined) return undefined;
		return same(entry.held.csrf, csrf) ? entry.held.state : undefined;
	}

	/** Hands a decided outcome over once; undefined when it was taken or there never was one. */
	finish(uid: string): ConsentOutcome | undefined {
		this.#sweep();
		const entry = this.#entries.get(uid);
		if (entry === undefined || entry.taken) return undefined;
		const { held } = entry;
		entry.taken = held.state !== "pending";
		if (held.state !== "approved") return { state: held.state };
		const { state, owner, grantId, scopes } = held;
		return { state, owner, grantId, scopes };
	}

	/** Undoes a finish whose outcome did not arrive, so that the next one hands it over. */
	putBack(uid: string): void {
		const entry = this.#entries.get(uid);
		if (entry !== undefined) entry.taken = false;
	}

	#wall(): number {
		return UtcMs.parse(this.#clock.wallMs());
	}

	/** An entry lives only while both clocks say so: setting the wall clock back keeps none alive. */
	#sweep(): { readonly wall: number; readonly mono: number } {
		const wall = this.#wall();
		const mono = this.#clock.monotonicMs();
		for (const [uid, entry] of this.#entries)
			if (!(wall < entry.expiresAt && mono < entry.deadline)) this.#entries.delete(uid);
		return { wall, mono };
	}

	#waiting(id: string): { readonly entry: Entry; readonly held: Pending } | undefined {
		this.#sweep();
		for (const entry of this.#entries.values()) {
			const { held } = entry;
			if (held.state === "pending" && held.request.id === id) return { entry, held };
		}
		return undefined;
	}

	/** Refused requests make room, finished or not. Strangers could fill every place otherwise. */
	#dropRefused(): boolean {
		for (const [uid, { held }] of this.#entries)
			if (held.state === "refused") return this.#entries.delete(uid);
		return false;
	}

	/** Never one that another request is showing: a code typed for the wrong request must not fit. */
	#freeCode(): string | undefined {
		const shown = new Set<string>();
		for (const { held } of this.#entries.values())
			if (held.state === "pending") shown.add(held.code);
		const free = CODES.filter((code) => !shown.has(code));
		return free.length > 0 ? free[randomInt(free.length)] : undefined;
	}

	#admit(counts: ConsentCounts, now: number): boolean {
		const { requests, pausedUntil } = counts;
		const lastMinute = requests.filter((at) => at > now - MINUTE_MS).length;
		const admitted =
			now >= pausedUntil &&
			lastMinute < CONSENT_LIMITS.perMinute &&
			requests.length < CONSENT_LIMITS.perDay;
		this.#counters.write({ ...counts, requests: admitted ? [...requests, now] : requests });
		return admitted;
	}

	#countDenial(now: number): void {
		const counts = this.#counts(now);
		const denialsInARow = counts.denialsInARow + 1;
		this.#counters.write(
			denialsInARow < CONSENT_LIMITS.denialsToPause
				? { ...counts, denialsInARow }
				: { ...counts, denialsInARow: 0, pausedUntil: now + CONSENT_LIMITS.pauseMs },
		);
	}

	/**
	 * Times after now count as now. Setting the clock back never lifts a limit, but can keep it on
	 * for up to as long as the clock went back.
	 */
	#counts(now: number): ConsentCounts {
		const { requests, denialsInARow, pausedUntil } = this.#counters.read();
		if (![...requests, denialsInARow, pausedUntil].every(whole))
			throw new Error("Consent counts are damaged");
		return {
			requests: requests.map((at) => Math.min(at, now)).filter((at) => at > now - DAY_MS),
			denialsInARow,
			pausedUntil: Math.min(pausedUntil, now + CONSENT_LIMITS.pauseMs),
		};
	}
}

function asked(
	csrf: string,
	code: string,
	facts: ConsentFacts,
	times: Pick<ConsentRequest, "requestedAt" | "expiresAt">,
): Pending {
	const scopes = Object.freeze([...facts.scopes]);
	const preselected = Object.freeze(scopes.filter((scope) => !UNTICKED.includes(scope)));
	const id = newId(times.requestedAt);
	const request = Object.freeze({ ...facts, ...times, id, scopes, preselected });
	return Object.freeze({ state: "pending", csrf, code, request });
}

function fits({ code, request }: Pending, answer: ConsentApproval): boolean {
	return (
		same(code, answer.code) &&
		answer.scopes.length > 0 &&
		answer.scopes.every((scope) => request.scopes.includes(scope))
	);
}
