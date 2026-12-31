import { type TimerClock, withDeadline } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import type { NativeOutboxDueCursor, NativeOutboxDueItem } from "./due-items.ts";
import type { ExpiryCandidatePage } from "./scheduler-expiry-candidates.ts";
import type { SchedulerLoopError, SchedulerTick, TickContext } from "./scheduler-loop.ts";
import {
	type ChannelHooks,
	type ClaimRequest,
	type ClaimResult,
	type HoldKind,
	type HoldView,
	type PreclaimTarget,
	type PreflightHook,
	SchedulerError,
	type SchedulerGate,
} from "./scheduler-ports.ts";
import {
	type AccountModeView,
	type BrokerDateSample,
	CLAIM_TIMEOUT_MS,
	type ClockReading,
	checkClaimWindow,
	decidePreclaim,
	HOLD_RETRY_MS,
	type HoldClock,
	isMonoMs,
	isWallMs,
	MIN_RETRY_MS,
	PACING_MS,
	type PlanRow,
	PRECLAIM_TIMEOUT_MS,
	PREFLIGHT_LEAD_MS,
	PREFLIGHT_TIMEOUT_MS,
	type PreclaimObservationFacts,
	planTick,
	rowWaitMs,
	type SendWindowMs,
	sampleOfRead,
	secondClock,
	snapshot,
	TICK_BUDGET_MS,
	watermarkMicros,
} from "./scheduler-rules.ts";

/** An approved item as it was when it was read, with the mode of its account at that moment. */
export interface DueItem
	extends Omit<NativeOutboxDueItem, "accountGeneration" | "scheduleKind" | "state"> {
	readonly state: PlanRow["state"];
	/** When an item in RETRY_WAIT may be tried again. */
	readonly retryAt?: number;
}

export interface DuePage {
	readonly items: readonly DueItem[];
	/** Null when nothing is left after this page. */
	readonly nextCursor: NativeOutboxDueCursor | null;
}

/**
 * Authenticated reads of APPROVED, SCHEDULED and RETRY_WAIT items that change nothing. A damaged
 * row throws, which holds its account and no other.
 */
export interface DueItems {
	/** Every account that can have such items. */
	accounts(): readonly string[];
	/**
	 * The account's items whose window begins by `until`. Those past their window are among them,
	 * and those of an account that can't send now, so that the tick can end or hold them.
	 */
	page(accountId: string, until: number, after: NativeOutboxDueCursor | null): DuePage;
	/** The item as it is stored now, or undefined once it has moved on. */
	item(outboxId: string): DueItem | undefined;
	/** The first moment after `after` at which the window of any item begins or is over. */
	nextDue(after: number): number | null;
}

export interface ExpirySweep {
	/** Candidates only: overdue proposals and items that lost their ground, or every approved item. */
	page(after: string | null): ExpiryCandidatePage;
	/** Checks the time and the state again in its own write; false when the item stays as it is. */
	expire(outboxId: string): boolean;
}

/** Ends the item in one write, so that it needs a new approval. False when it had moved on. */
export type EndItem = (
	item: DueItem,
	reason: "new_reply" | "channel_changed" | "policy",
) => boolean;

/** A due item that has passed its checks. */
export interface PlannedSend extends Pick<PlanRow, "kind" | "pacingKey"> {
	readonly claim: ClaimRequest;
}

export type SendResult =
	/** It was claimed, and its attempt is over. */
	| { readonly kind: "ended" }
	/** Nothing was claimed. Busy for HOLD_RETRY_MS or longer holds every item of the account. */
	| Exclude<ClaimResult, { readonly kind: "claimed" }>;

/** The executor. It claims an item through its ClaimPort and sends it at most once. */
export interface SendPort {
	/** The signal can end the claim, never a request. */
	execute(due: PlannedSend, signal: AbortSignal): Promise<SendResult>;
	/** When the next send with this pacing key may start. */
	pacingReleaseMono(key: string): number | undefined;
}

export interface OutboxTickOptions {
	readonly clock: TimerClock;
	readonly gate: SchedulerGate;
	/** Items of a channel without hooks are held, as in an account that isn't available. */
	readonly channels: Readonly<Partial<Record<PlanRow["kind"], ChannelHooks>>>;
	readonly items: DueItems;
	/** Proposals that nobody approved in time, and items whose account can't send them any more. */
	readonly pending: ExpirySweep;
	/** Approved items whose window has passed. */
	readonly missed: ExpirySweep;
	readonly end: EndItem;
	readonly executor: SendPort;
	/** Wakes the loop when a send ends after its tick, so that the account's next item can go. */
	readonly wake: () => void;
	/**
	 * Once for each reason of a hold while it lasts, for the alert and the audit row. When it throws,
	 * that counts as a failure of the store, and it is called again.
	 */
	readonly onHold?: (hold: HoldView) => void;
	/** When the store fails outside the sends, and again only after an hour without a failure. */
	readonly onError?: (code: SchedulerLoopError) => void;
}

export interface DueTime {
	/** The first start, which can be over already. */
	readonly notBefore: number;
	/** The last end of what is being sent or starts within 15 minutes; null when nothing does. */
	readonly deliverBy: number | null;
}

export interface OutboxTick {
	readonly tick: SchedulerTick;
	/** What is held, as of the last tick. */
	holds(): readonly HoldView[];
	/**
	 * When the hub is needed for a send next, as of the last tick. Null when no item waits, or only
	 * ones that are due while their account can't send.
	 */
	nextDue(): DueTime | null;
}

interface Row extends PlanRow {
	readonly item: DueItem;
}
/** Undefined when the executor failed. */
type Unsent = Exclude<SendResult, { readonly kind: "ended" }> | undefined;
interface Episode {
	readonly view: HoldView;
	readonly told: Set<HoldKind>;
}
interface Pass {
	readonly sweep: ExpirySweep;
	/** The ids it hasn't come to yet; undefined between two passes. */
	rest: Iterator<string, void> | undefined;
	nextMono: number;
}
interface Reading {
	readonly sample: BrokerDateSample | undefined;
	readonly facts: PreclaimObservationFacts;
	readonly newestInbound: string | null;
}

// Every expiry checks the whole audit log, so with a long log a tick has time for only a few.
const SWEEP_SLICE_MS = 100;
const SWEEP_PAUSE_MS = 300_000;
const QUIET_MS = 3_600_000;
// A read that the end of its tick cut shorter than this says nothing about the provider.
const FAIR_READ_MS = PRECLAIM_TIMEOUT_MS / 2;
const FACTS: ReadonlySet<unknown> = new Set(["unchanged", "changed", "unknown"]);
// The gate closed, the loop stopped or the tick ran out of time: nothing is known about the item.
const INTERRUPTED: SchedulerError = new SchedulerError("SCHEDULER_STATE");

function rowOf(item: DueItem): Row {
	const { outboxId, accountId, state, window, retryAt = 0, preclaim } = item;
	const { kind, chat } = preclaim;
	return {
		id: outboxId,
		accountId,
		kind,
		pacingKey: chat === undefined ? accountId : `${accountId}/${chat.channelId}`,
		state,
		notBefore: Math.max(window.notBefore, retryAt),
		deliverBy: window.deliverBy,
		item,
	};
}

/** A port's answer, or undefined when it failed. Its error may hold private text. */
async function answered<T>(work: () => Promise<T>): Promise<T | undefined> {
	try {
		return await work();
	} catch {
		return undefined;
	}
}

/** False when the listener threw. One that fails, now or later, never stops the sends. */
function notified(listener: () => unknown): boolean {
	try {
		void Promise.resolve(listener()).catch(() => {});
		return true;
	} catch {
		return false;
	}
}

/**
 * The work of one scheduler tick, for SchedulerLoop. It ends what has expired, checks each account
 * up to 15 minutes ahead, and hands every due item that passes its pre-claim read and both clocks
 * to the executor. An item that can't go out now is held and tried again.
 *
 * Reads and sends of different accounts run side by side, so one that hangs delays only its own
 * item, and what is approved during the tick: that waits for the next one, at most 15 seconds.
 * An account has one send at a time, and a send may go on after its tick. Nothing here grants a
 * send: the claim checks everything again. Holds and retry times live in memory only.
 */
export function createOutboxTick(options: OutboxTickOptions): OutboxTick {
	const { clock, gate, channels, items, pending, missed, end, executor, wake, onHold, onError } =
		snapshot(
			options,
			["clock", "gate", "channels", "items", "pending", "missed", "end", "executor", "wake"],
			["onHold", "onError"],
			"SCHEDULER_CONFIG",
		) as unknown as OutboxTickOptions;

	const passes = [pending, missed].map((sweep): Pass => ({ sweep, rest: undefined, nextMono: 0 }));
	/** Items that have started or start within the pre-flight lead. */
	let due = new Map<string, Row>();
	/** Items whose window has passed, as the last scan found them. */
	let lapsed: ReadonlySet<string> = new Set();
	/** The first start when nothing is due. */
	let later: number | null = null;
	/** An item has one at a time, an account one for each of its problems. */
	const episodes = new Map<string, Episode>();
	/** Items and accounts share this map, since their ids never collide. */
	const retries = new Map<string, number>();
	const checked = new Set<string>();
	/** The account's send that isn't over, which can outlive its tick. */
	const sending = new Map<string, SendWindowMs>();
	/** Items whose last send didn't end, by what the executor answered. */
	const answers = new Map<string, { readonly version: number; readonly answer: Unsent }>();

	let signal: AbortSignal | undefined;
	let latest: ClockReading = { wall: 0, mono: 0 };
	let budgetEnd = 0;
	let nudge: (() => void) | undefined;
	let quietMono = 0;
	const flights = new Set<Promise<void>>();
	/** Items being checked now, and when their account may start its next one beside them. */
	const attempts = new Map<string, { readonly accountId: string; readonly nextMono: number }>();

	const turn: HoldClock = {
		itemRetryMono: (id) => retries.get(id),
		accountRetryMono: (accountId) =>
			sending.has(accountId) ? Number.POSITIVE_INFINITY : retries.get(accountId),
		pacingReleaseMono: (key) => executor.pacingReleaseMono(key),
	};
	const starting: HoldClock = {
		itemRetryMono: (id) => (attempts.has(id) ? Number.POSITIVE_INFINITY : retries.get(id)),
		accountRetryMono(accountId) {
			let at = turn.accountRetryMono(accountId) ?? 0;
			for (const other of attempts.values())
				if (other.accountId === accountId) at = Math.max(at, other.nextMono);
			return at;
		},
		pacingReleaseMono: turn.pacingReleaseMono,
	};

	function open(): boolean {
		try {
			return signal !== undefined && !signal.aborted && gate.state() === "running";
		} catch {
			return false;
		}
	}
	function guarded<T>(work: () => T): T {
		if (!open()) throw INTERRUPTED;
		return work();
	}
	/** A failure of one item or account ends there, unless the whole tick has ended. */
	function contain(error: unknown): void {
		if (error === INTERRUPTED || !open()) throw INTERRUPTED;
	}

	function read(): ClockReading {
		const wall = clock.wallMs();
		const mono = clock.monotonicMs();
		if (!isWallMs(wall) || !isMonoMs(mono)) throw new SchedulerError("SCHEDULER_DATA");
		latest = { wall, mono };
		return latest;
	}
	/** For what has already happened, which a clock that stops answering can't undo. */
	function noted(): ClockReading {
		try {
			return read();
		} catch {
			return latest;
		}
	}
	const timeLeft = (limit: number): number =>
		Math.max(0, Math.min(limit, Math.floor(budgetEnd - latest.mono)));

	function retry(key: string, inMs: number = HOLD_RETRY_MS): void {
		retries.set(key, noted().mono + inMs);
	}
	const accountKey = (accountId: string, kind: HoldKind): string =>
		`${accountId} ${kind === "skew" ? "clock" : kind}`;
	function hold(accountId: string, outboxId: string | null, kind: HoldKind): void {
		const key = outboxId ?? accountKey(accountId, kind);
		const held = episodes.get(key);
		const told = held?.told ?? new Set<HoldKind>();
		const view: HoldView = Object.freeze({
			outboxId,
			accountId,
			kind,
			scope: outboxId === null ? "account" : "item",
			sinceWall: held?.view.sinceWall ?? noted().wall,
		});
		episodes.set(key, { view, told });
		if (told.has(kind) || !open()) return;
		if (notified(() => onHold?.(view))) told.add(kind);
		else fault();
	}
	function release(accountId: string, kind: "account" | "clock" | "data" | "preflight"): void {
		episodes.delete(accountKey(accountId, kind));
	}
	function drop(outboxId: string): void {
		due.delete(outboxId);
		episodes.delete(outboxId);
		retries.delete(outboxId);
		checked.delete(outboxId);
	}

	function fault(): void {
		const { mono } = noted();
		if (mono >= quietMono) notified(() => onError?.("SCHEDULER_STORE"));
		quietMono = mono + QUIET_MS;
	}
	function expire(sweep: ExpirySweep, outboxId: string): boolean {
		try {
			return guarded(() => sweep.expire(outboxId));
		} catch (error) {
			contain(error);
			fault();
			return false;
		}
	}
	function* candidates(sweep: ExpirySweep): Generator<string, void> {
		let after: string | null = null;
		do {
			const from: string | null = after;
			const page: ExpiryCandidatePage = guarded(() => sweep.page(from));
			yield* page.ids;
			after = page.nextCursor;
		} while (after !== null);
	}
	/** Ends what has expired, for a moment in each tick. True when it leaves some of that. */
	function tidy(): boolean {
		const until = read().mono + SWEEP_SLICE_MS;
		for (const outboxId of lapsed) {
			if ((retries.get(outboxId) ?? 0) > latest.mono) continue;
			if (read().mono >= until) return true;
			if (!expire(missed, outboxId)) retry(outboxId, SWEEP_PAUSE_MS);
		}
		for (const pass of passes) {
			if (pass.nextMono > latest.mono) continue;
			try {
				pass.rest ??= candidates(pass.sweep);
				for (;;) {
					if (read().mono >= until) return pass.sweep === pending;
					const { done, value } = pass.rest.next();
					if (done) break;
					if (pass.sweep === missed && (due.has(value) || lapsed.has(value))) continue;
					if (expire(pass.sweep, value)) drop(value);
				}
			} catch (error) {
				pass.rest = undefined;
				contain(error);
				fault();
			}
			pass.rest = undefined;
			pass.nextMono = latest.mono + SWEEP_PAUSE_MS;
		}
		return false;
	}

	const modeOf = ({ kind, item }: Row): AccountModeView =>
		channels[kind] === undefined ? "unavailable" : item.accountMode;
	/** The due items of accounts that can send. */
	const sendable = (): Row[] => [...due.values()].filter((row) => modeOf(row) === "full");

	/** Reads every page. One that brings nothing new could go on for ever, so it refuses. */
	function waiting(accountId: string, until: number): DueItem[] {
		const found = new Map<string, DueItem>();
		let after: NativeOutboxDueCursor | null = null;
		do {
			const from: NativeOutboxDueCursor | null = after;
			const page: DuePage = guarded(() => items.page(accountId, until, from));
			const size = found.size + page.items.length;
			for (const item of page.items) found.set(item.outboxId, item);
			after = page.nextCursor;
			if (found.size < size || (page.items.length === 0 && after !== null))
				throw new SchedulerError("SCHEDULER_DATA");
		} while (after !== null);
		return [...found.values()];
	}
	function lookAhead(after: number): number | null | undefined {
		try {
			return guarded(() => items.nextDue(after));
		} catch (error) {
			contain(error);
			fault();
			return undefined;
		}
	}
	/**
	 * Reads the items to plan, and forgets what the last ticks noted about others. False when nothing
	 * starts by then.
	 */
	function scan(until: number): boolean {
		const { wall } = latest;
		const found = new Map<string, Row>();
		const passed = new Set<string>();
		const unreadable = new Set<string>();
		const first = lookAhead(0);
		// When that can't be read, each account has to say.
		const near = first === undefined || (first !== null && first <= until);
		later = near ? null : first;
		for (const accountId of near ? guarded(() => items.accounts()) : []) {
			try {
				for (const item of waiting(accountId, until))
					if (item.window.deliverBy < wall) passed.add(item.outboxId);
					else found.set(item.outboxId, rowOf(item));
				release(accountId, "data");
			} catch (error) {
				contain(error);
				unreadable.add(accountId);
				hold(accountId, null, "data");
			}
		}
		due = found;
		lapsed = passed;
		const accounts = new Set(Array.from(found.values(), ({ accountId }) => accountId));
		for (const [key, { view }] of episodes) {
			const waits =
				view.outboxId === null ? accounts.has(view.accountId) : found.has(view.outboxId);
			if (!waits && !unreadable.has(view.accountId)) episodes.delete(key);
		}
		for (const key of retries.keys())
			if (!found.has(key) && !passed.has(key) && !accounts.has(key)) retries.delete(key);
		for (const outboxId of answers.keys()) if (!found.has(outboxId)) answers.delete(outboxId);
		for (const outboxId of checked) {
			const row = found.get(outboxId);
			if (row === undefined || modeOf(row) !== "full") checked.delete(outboxId);
		}
		return near;
	}

	/** A page is only a hint: once an item or its mode has changed, it is left to the next tick. */
	function reread({ id, item }: Row): DueItem | undefined {
		const found = guarded(() => items.item(id));
		if (found?.version === item.version && found.accountMode === item.accountMode) return found;
		drop(id);
		return undefined;
	}
	function fly(work: Promise<void>): void {
		const flight = work
			.catch(() => {})
			.finally(() => {
				flights.delete(flight);
			});
		flights.add(flight);
	}

	async function accountProblem(
		first: Row,
		list: readonly Row[],
		preflight: PreflightHook,
	): Promise<HoldKind | undefined> {
		const { accountId } = first;
		const { wall, mono } = read();
		const target = Object.freeze({
			readId: newId(wall),
			accountId,
			outboxIds: Object.freeze(list.map(({ id }) => id)),
			earliestNotBefore: Math.min(...list.map(({ notBefore }) => notBefore)),
		});
		const answer = await withDeadline(
			clock,
			timeLeft(PREFLIGHT_TIMEOUT_MS),
			(limit) => preflight(target, limit),
			signal,
		);
		if (!answer.ok) return "preflight";
		const { ok, date, failure } = snapshot(answer.value, ["ok"], ["date", "failure"]);
		if (ok !== true) return failure === "clock" ? "clock" : "preflight";
		if (date === undefined) return undefined;
		const now = read();
		const second = sampleOfRead(date, target.readId, mono)
			? secondClock(date, now, accountId)
			: undefined;
		if (second === undefined) return "clock";
		const window = checkClaimWindow(first.item.window, now.wall, second);
		if (!window.ok && window.hold === "skew") return "skew";
		release(accountId, "clock");
		return undefined;
	}
	async function checkAccount(
		first: Row,
		list: readonly Row[],
		preflight: PreflightHook,
	): Promise<void> {
		const { accountId } = first;
		for (const { id } of list) retries.set(id, Number.POSITIVE_INFINITY);
		const problem = await accountProblem(first, list, preflight).catch((): HoldKind => "preflight");
		for (const { id } of list) retries.delete(id);
		if (!open()) return;
		if (problem === undefined) {
			for (const { id } of list) checked.add(id);
			release(accountId, "preflight");
			return;
		}
		hold(accountId, null, problem);
		for (const row of due.values())
			if (row.accountId === accountId && row.state === "SCHEDULED") {
				checked.delete(row.id);
				retry(row.id);
			}
	}
	/** A scheduled item goes out only after its account passed a check, when the channel has one. */
	const unchecked = ({ id, kind, state }: Row): boolean =>
		state === "SCHEDULED" && channels[kind]?.preflight !== undefined && !checked.has(id);
	function checkAccounts(): void {
		const waiting = sendable().filter(unchecked);
		for (const list of Map.groupBy(waiting, ({ accountId }) => accountId).values()) {
			const [first] = list;
			if (first === undefined) continue;
			const hooks = channels[first.kind];
			const preflight = hooks?.preflight?.bind(hooks);
			if (preflight === undefined || list.every(({ id }) => (retries.get(id) ?? 0) > latest.mono))
				continue;
			fly(checkAccount(first, list, preflight));
		}
	}

	/** The pre-claim read, or undefined when it failed. What it reports is only data. */
	async function lookUp({ kind, item }: Row, hooks: ChannelHooks): Promise<Reading | undefined> {
		const { wall, mono } = read();
		const limitMs = timeLeft(PRECLAIM_TIMEOUT_MS);
		const target: PreclaimTarget = Object.freeze({ ...item.preclaim, readId: newId(wall) });
		const answer = await withDeadline(
			clock,
			limitMs,
			(limit) => hooks.preclaim(target, limit),
			signal,
		);
		if (!answer.ok) {
			if (answer.reason === "timeout" && limitMs < FAIR_READ_MS) throw INTERRUPTED;
			return undefined;
		}
		let raw: Readonly<Record<string, unknown>>;
		try {
			raw = snapshot(answer.value, ["date", "complete", "facts", "newestInbound"]);
		} catch {
			return undefined;
		}
		const newestInbound = raw.newestInbound as string | null;
		const micros = newestInbound === null ? null : watermarkMicros(kind, newestInbound);
		if (micros === undefined || typeof raw.complete !== "boolean" || !FACTS.has(raw.facts))
			return undefined;
		return {
			sample: sampleOfRead(raw.date, target.readId, mono)
				? (raw.date as BrokerDateSample)
				: undefined,
			facts: {
				complete: raw.complete,
				facts: raw.facts as PreclaimObservationFacts["facts"],
				newestInbound: micros,
			},
			newestInbound,
		};
	}

	/** Deals with an item that wasn't sent. True when it is over or has changed. */
	function settle(row: Row): boolean {
		const { id, accountId, item } = row;
		const last = answers.get(id);
		answers.delete(id);
		if (last?.version !== item.version) return false;
		const { answer } = last;
		if (answer?.kind === "busy") {
			// Short waits are normal. A long one says that the account can't send for now, for
			// example because its token can't be refreshed.
			if (answer.retryInMs >= HOLD_RETRY_MS) hold(accountId, null, "account");
			return false;
		}
		release(accountId, "account");
		if (reread(row) === undefined) return true;
		const reason = answer?.reason;
		// The claim looks once more, so it can find a new reply or the end of the window.
		const over =
			reason === "voided"
				? guarded(() => end(item, "new_reply"))
				: reason === "window" && expire(missed, id);
		if (over) drop(id);
		else hold(accountId, id, reason === "window" ? "clock" : "data");
		return over;
	}
	async function send(row: Row, claim: ClaimRequest): Promise<void> {
		const { id, accountId, kind, pacingKey, item } = row;
		const running = signal;
		if (running === undefined || !open()) throw INTERRUPTED;
		sending.set(accountId, claim.window);
		const sent = answered(() => executor.execute({ claim, kind, pacingKey }, running)).then(
			(result) => {
				if (result?.kind === "ended") {
					drop(id);
					release(accountId, "account");
				} else {
					const inMs = result?.kind === "busy" ? result.retryInMs : HOLD_RETRY_MS;
					retry(id, inMs > MIN_RETRY_MS ? Math.min(inMs, HOLD_RETRY_MS) : MIN_RETRY_MS);
					// Its other items would fail the same way, one after the other, and each would take a
					// place that another account needs.
					if (result?.kind === "busy" && inMs >= HOLD_RETRY_MS) retry(accountId);
					answers.set(id, { version: item.version, answer: result });
				}
				sending.delete(accountId);
				if (nudge !== undefined) nudge();
				else notified(wake);
			},
		);
		const waited = await withDeadline(clock, timeLeft(CLAIM_TIMEOUT_MS), () => sent, running);
		if (waited.ok) settle(row);
	}

	async function attempt(row: Row): Promise<void> {
		const { id, accountId, kind, state } = row;
		const immediate = state === "APPROVED";
		const hooks = channels[kind];
		const full = modeOf(row) === "full";
		// Its last send may have come back only after its tick.
		if (settle(row)) return;
		let reading: Reading | undefined;
		if (!immediate && hooks !== undefined && full) {
			if (unchecked(row)) {
				// Accounts are checked when a tick starts, so the item waits for the next one.
				retry(id, MIN_RETRY_MS);
				return;
			}
			reading = await lookUp(row, hooks);
		}
		// Nothing goes out of an account that can't send now, so what the page said is enough there.
		const item = full ? reread(row) : row.item;
		if (item === undefined) return;
		const now = read();
		const verdict = decidePreclaim({
			window: item.window,
			hubNow: now.wall,
			immediate,
			second: secondClock(reading?.sample, now, accountId),
			sampleUsable: reading?.sample !== undefined,
			accountMode: modeOf(row),
			observation: reading?.facts,
			holdIfNewInbound: item.holdIfNewInbound,
			watermark: item.preclaim.inboundWatermark,
		});
		switch (verdict.kind) {
			case "claim":
				if (!immediate) release(accountId, "clock");
				// Another item of the account may have gone first while this one was read.
				if (rowWaitMs(row, turn, now) > 0) return;
				await send(row, {
					outboxId: id,
					accountId,
					from: state,
					window: item.window,
					second: reading?.sample ?? null,
					checked: { early: verdict.early, late: verdict.late },
					newestInbound: reading?.newestInbound ?? null,
				});
				return;
			case "cancel":
				if (guarded(() => end(item, "policy"))) drop(id);
				else retry(id);
				return;
			case "void": {
				const { reason } = verdict;
				// The provider's clock can say "missed" while the sweep's own clock is still behind.
				if (reason === "missed" ? expire(missed, id) : guarded(() => end(item, reason))) drop(id);
				else retry(id);
				return;
			}
			case "refuse":
				hold(accountId, id, "data");
				retry(id);
				return;
			case "hold": {
				const scoped = verdict.scope === "item";
				if (verdict.hold === "early") {
					episodes.delete(id);
					release(accountId, "clock");
				} else {
					if (!scoped) episodes.delete(id);
					hold(accountId, scoped ? id : null, verdict.hold);
				}
				retry(scoped ? id : accountId, verdict.retryInMs);
			}
		}
	}
	function begin(row: Row): void {
		const { id, accountId, kind } = row;
		attempts.set(id, { accountId, nextMono: latest.mono + PACING_MS[kind] });
		fly(
			attempt(row)
				.catch((error: unknown) => {
					contain(error);
					hold(accountId, id, "data");
					retry(id);
				})
				.finally(() => {
					attempts.delete(id);
				}),
		);
	}

	/** Starts items as they become due, until every check and read of this tick is over. */
	async function work(): Promise<void> {
		budgetEnd = read().mono + TICK_BUDGET_MS;
		try {
			if (open()) checkAccounts();
			for (;;) {
				const now = read();
				if (budgetEnd - now.mono >= MIN_RETRY_MS && open())
					for (const { id } of planTick([...due.values()], starting, now).eligible) {
						const row = due.get(id);
						if (row !== undefined && rowWaitMs(row, starting, now) === 0) begin(row);
					}
				if (flights.size === 0 || !open()) return;
				const { eligible, waitMs } = planTick([...due.values()], starting, now);
				const changed = Promise.withResolvers<void>();
				nudge = changed.resolve;
				const waited = await withDeadline(
					clock,
					eligible.length > 0 ? HOLD_RETRY_MS : waitMs,
					() => Promise.race([changed.promise, ...flights]),
					signal,
				);
				nudge = undefined;
				// A clock that can't wait must not turn this into a busy loop.
				if (!waited.ok && waited.reason === "failed" && flights.size > 0)
					await Promise.race(flights);
			}
		} finally {
			nudge = undefined;
			await Promise.all(flights);
		}
	}

	async function tick(context: TickContext): Promise<number> {
		if (signal !== undefined) throw new SchedulerError("SCHEDULER_STATE");
		signal = context.signal;
		latest = context.now;
		try {
			if (context.reason === "resumed" || context.reason === "divergence") {
				retries.clear();
				checked.clear();
				for (const pass of passes) {
					pass.rest = undefined;
					pass.nextMono = 0;
				}
			}
			const until = read().wall + PREFLIGHT_LEAD_MS;
			const near = scan(until);
			const more = tidy();
			await work();
			if (near && due.size === 0) {
				const next = lookAhead(until);
				later = next === undefined ? until : next;
			}
			if (!open()) return HOLD_RETRY_MS;
			const { waitMs } = planTick([...due.values()], turn, read());
			return more ? Math.min(waitMs, MIN_RETRY_MS) : waitMs;
		} catch (error) {
			if (error === INTERRUPTED) return HOLD_RETRY_MS;
			throw error;
		} finally {
			signal = undefined;
		}
	}

	return Object.freeze({
		tick,
		holds: () => Object.freeze(Array.from(episodes.values(), ({ view }) => view)),
		nextDue(): DueTime | null {
			const windows: SendWindowMs[] = [...sendable(), ...sending.values()];
			if (windows.length === 0)
				return later === null ? null : Object.freeze({ notBefore: later, deliverBy: null });
			return Object.freeze({
				notBefore: Math.min(...windows.map(({ notBefore }) => notBefore)),
				deliverBy: Math.max(...windows.map(({ deliverBy }) => deliverBy)),
			});
		},
	});
}
