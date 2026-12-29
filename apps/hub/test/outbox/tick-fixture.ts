import { SchedulerLoop, type TickReason } from "../../src/outbox/scheduler-loop.ts";
import type {
	ClaimRequest,
	HoldView,
	PreclaimObservation,
	PreclaimTarget,
	PreflightResult,
	PreflightTarget,
	SchedulerGate,
} from "../../src/outbox/scheduler-ports.ts";
import {
	type BrokerDateSample,
	checkClaimWindow,
	PACING_MS,
	secondClock,
} from "../../src/outbox/scheduler-rules.ts";
import {
	createOutboxTick,
	type DueItem,
	type OutboxTick,
	type OutboxTickOptions,
	type PlannedSend,
	type SendResult,
} from "../../src/outbox/tick.ts";
import { ACCOUNT_A, FakeClock, observe, settle, ulidFor } from "./scheduler-fixture.ts";

export const START: number = Date.UTC(2026, 9, 17, 9);
export const SECOND = 1_000;
export const MINUTE = 60_000;

/** Knows whether its last answer let the next store call through. */
export class TickGate implements SchedulerGate {
	/** Closes for good after this many answers. */
	closesAfter: number = Number.POSITIVE_INFINITY;
	value: "running" | "paused" = "running";
	reads = 0;
	fresh = false;

	state(): "running" | "paused" {
		const answer = ++this.reads > this.closesAfter ? "paused" : this.value;
		this.fresh = answer === "running";
		return answer;
	}
}

export interface StoredItem {
	readonly id: string;
	readonly accountId: string;
	/** Null for an email. */
	readonly channel: string | null;
	readonly notBefore: number;
	readonly deliverBy: number;
	readonly retryAt?: number;
	readonly holdIfNewInbound: boolean;
	readonly watermark: number | null;
	state: DueItem["state"] | "SENDING" | "NEEDS_REAPPROVAL";
	reason: string | null;
	version: number;
}

export interface ClaimCall {
	readonly request: ClaimRequest;
	readonly wall: number;
	readonly mono: number;
	/** The provider's own time at that moment. */
	readonly provider: number;
}
export type Refusal = Exclude<SendResult, { readonly kind: "ended" }>;

const live: ReadonlySet<string> = new Set<DueItem["state"]>([
	"APPROVED",
	"SCHEDULED",
	"RETRY_WAIT",
]);

/** An item as the store's own page shows it. */
function dueItem(item: StoredItem, accountMode: DueItem["accountMode"]): DueItem {
	const { id, accountId, channel, notBefore, deliverBy, retryAt, version, state } = item;
	const common = {
		outboxId: id,
		accountId,
		conversationId: null,
		inboundWatermark: item.watermark,
	};
	return {
		outboxId: id,
		accountId,
		accountMode,
		version,
		state: state as DueItem["state"],
		window: { notBefore, deliverBy },
		...(retryAt === undefined ? {} : { retryAt }),
		holdIfNewInbound: item.holdIfNewInbound,
		preclaim:
			channel === null
				? { ...common, kind: "email", email: {} }
				: {
						...common,
						kind: "chat",
						chat: {
							channelId: channel,
							channelName: "general",
							channelType: "public",
							external: false,
							shared: false,
							memberCount: 3,
						},
					},
	};
}

/**
 * A tick with a fake store, provider and executor on the test clock. The store answers like the
 * real one and notes every call that the gate didn't let through just before.
 */
export class TickHub {
	readonly clock: FakeClock = new FakeClock(START);
	readonly gate: TickGate = new TickGate();
	readonly items: Map<string, StoredItem> = new Map();
	readonly expired: Set<string> = new Set();
	readonly modes: Map<string, DueItem["accountMode"]> = new Map();
	/** Accounts that are being disconnected, so that the store lists none of their items. */
	readonly silent: Set<string> = new Set();
	readonly calls: string[] = [];
	readonly unguarded: string[] = [];
	readonly reads: PreclaimTarget[] = [];
	readonly checks: PreflightTarget[] = [];
	readonly claims: ClaimCall[] = [];
	readonly sent: string[] = [];
	readonly told: HoldView[] = [];
	readonly errors: string[] = [];
	wakes = 0;
	pageSize = 100;
	/** How long each store call takes. */
	storeMs = 0;
	latency = 200;
	/** How far the provider's clock is ahead of the true time. */
	providerOffset = 0;
	newestInbound: string | null = null;

	read: (target: PreclaimTarget, signal: AbortSignal) => Promise<PreclaimObservation> = (
		target,
		signal,
	) => this.observation(target, signal);
	check: (target: PreflightTarget, signal: AbortSignal) => Promise<PreflightResult> = async (
		target,
		signal,
	) => ({ ok: true, date: await this.date(target, signal) });
	/** The executor's claim; undefined when the item is claimed. */
	claim: (request: ClaimRequest, signal: AbortSignal) => Promise<Refusal | undefined> = async (
		request,
	) => this.claimNow(request);
	/** The request of a claimed item. */
	send: (outboxId: string) => Promise<void> = async () => {};
	/** Called before each store call; a test makes it throw. */
	fault: (call: string) => void = () => {};

	readonly options: OutboxTickOptions;
	readonly body: OutboxTick;
	readonly loop: SchedulerLoop;
	readonly #startMono: number;
	readonly #releases = new Map<string, number>();
	#next = 0;

	constructor(change: (options: OutboxTickOptions) => OutboxTickOptions = (options) => options) {
		const { clock, gate } = this;
		this.#startMono = clock.mono;
		const hooks = {
			preclaim: (target: PreclaimTarget, signal: AbortSignal) => {
				this.reads.push(target);
				return this.read(target, signal);
			},
			preflight: (target: PreflightTarget, signal: AbortSignal) => {
				this.checks.push(target);
				return this.check(target, signal);
			},
		};
		this.options = change({
			clock,
			gate,
			channels: { email: hooks, chat: hooks },
			items: {
				accounts: () => {
					this.#store("accounts");
					return [...new Set(this.#listed().map(({ accountId }) => accountId))].sort();
				},
				page: (accountId, until, after) => {
					this.#store(`page ${accountId}`);
					const rest = this.#listed()
						.filter((item) => item.accountId === accountId && item.notBefore <= until)
						.sort((a, b) => a.notBefore - b.notBefore || (a.id < b.id ? -1 : 1))
						.map((item) => this.#due(item))
						.filter(
							({ outboxId, window: { notBefore } }) =>
								after === null ||
								notBefore > after.notBefore ||
								(notBefore === after.notBefore && outboxId > after.outboxId),
						);
					const page = rest.slice(0, this.pageSize);
					const last = page.at(-1);
					return {
						items: page,
						nextCursor:
							last !== undefined && rest.length > page.length
								? { notBefore: last.window.notBefore, outboxId: last.outboxId }
								: null,
					};
				},
				item: (outboxId) => {
					this.#store(`item ${outboxId}`);
					const item = this.#listed().find(({ id }) => id === outboxId);
					return item && this.#due(item);
				},
				nextDue: (after) => {
					this.#store("nextDue");
					const moments = this.#listed()
						.map(({ notBefore, deliverBy }) => [notBefore, deliverBy + 1].find((at) => at > after))
						.filter((at) => at !== undefined);
					return moments.length === 0 ? null : Math.min(...moments);
				},
			},
			pending: {
				page: (after) => {
					this.#store("pending");
					return this.#page(this.expired, after);
				},
				expire: (id) => {
					this.#store(`expire ${id}`);
					return this.expired.delete(id);
				},
			},
			missed: {
				page: (after) => {
					this.#store("missed");
					return this.#page(
						this.#live().map(({ id }) => id),
						after,
					);
				},
				expire: (id) => {
					this.#store(`miss ${id}`);
					const item = this.items.get(id);
					if (item === undefined || !live.has(item.state) || clock.wall <= item.deliverBy)
						return false;
					return this.#move(item, "NEEDS_REAPPROVAL", "missed");
				},
			},
			end: ({ outboxId, version }, reason) => {
				this.#store(`end ${outboxId}`);
				const item = this.items.get(outboxId);
				if (item?.version !== version) return false;
				return this.#move(item, "NEEDS_REAPPROVAL", reason);
			},
			executor: {
				execute: (due, signal) => this.#execute(due, signal),
				pacingReleaseMono: (key) => this.#releases.get(key),
			},
			wake: () => {
				this.wakes++;
				this.loop.wake();
			},
			onHold: (hold) => {
				this.#store(`hold ${hold.kind} ${hold.outboxId ?? hold.accountId}`);
				this.told.push(hold);
			},
			onError: (code) => {
				this.errors.push(code);
			},
		});
		this.body = createOutboxTick(this.options);
		this.loop = new SchedulerLoop({
			clock,
			gate,
			tick: this.body.tick,
			onError: (code) => {
				this.errors.push(`loop ${code}`);
			},
		});
	}

	add(input: Partial<StoredItem> = {}): StoredItem {
		const notBefore = input.notBefore ?? this.clock.wall;
		const item: StoredItem = {
			id: ulidFor(++this.#next),
			accountId: ACCOUNT_A,
			channel: null,
			notBefore,
			deliverBy: notBefore + 15 * MINUTE,
			holdIfNewInbound: true,
			watermark: null,
			state: "SCHEDULED",
			reason: null,
			version: 1,
			...input,
		};
		this.items.set(item.id, item);
		return item;
	}

	/** The true time plus the provider's own error; a jump of the hub clock doesn't move it. */
	providerTime(): number {
		return START + (this.clock.mono - this.#startMono) + this.providerOffset;
	}
	async date(
		{ readId, accountId }: { readonly readId: string; readonly accountId: string },
		signal: AbortSignal,
	): Promise<BrokerDateSample> {
		const { clock } = this;
		const requested = { requestWall: clock.wall, requestMono: clock.mono };
		await clock.after(this.latency, signal);
		return observe(
			this.providerTime(),
			{ ...requested, responseWall: clock.wall, responseMono: clock.mono },
			readId,
			accountId,
		);
	}
	async observation(
		target: PreclaimTarget,
		signal: AbortSignal,
		change: Partial<PreclaimObservation> = {},
	): Promise<PreclaimObservation> {
		return {
			date: await this.date(target, signal),
			complete: true,
			facts: "unchanged",
			newestInbound: this.newestInbound,
			...change,
		};
	}
	/** The claim's own final write: it checks the state and both clocks again. */
	claimNow(request: ClaimRequest): Refusal | undefined {
		const { clock } = this;
		const item = this.items.get(request.outboxId);
		if (item?.state !== request.from) return { kind: "refused", reason: "state" };
		const second =
			request.second === null
				? clock.wall
				: secondClock(request.second, { wall: clock.wall, mono: clock.mono }, request.accountId);
		if (!checkClaimWindow(request.window, clock.wall, second).ok)
			return { kind: "refused", reason: "window" };
		this.#move(item, "SENDING", null);
		return undefined;
	}
	/** Like the executor: the pace runs from the start of a send and again from its end. */
	async #execute(due: PlannedSend, signal: AbortSignal): Promise<SendResult> {
		const { clock } = this;
		const { claim, kind, pacingKey } = due;
		this.#store(`send ${claim.outboxId}`);
		this.claims.push({
			request: claim,
			wall: clock.wall,
			mono: clock.mono,
			provider: this.providerTime(),
		});
		const refusal = await this.claim(claim, signal);
		if (refusal !== undefined) return refusal;
		this.sent.push(claim.outboxId);
		this.#releases.set(pacingKey, clock.mono + PACING_MS[kind]);
		await this.send(claim.outboxId);
		this.#releases.set(pacingKey, clock.mono + PACING_MS[kind]);
		return { kind: "ended" };
	}

	/** Runs one tick on its own, moving the clock from wait to wait until it returns. */
	async tick(
		reason: TickReason = "timer",
		stop: AbortController = new AbortController(),
	): Promise<number> {
		const { clock } = this;
		let done = false;
		const work = Promise.resolve(
			this.body.tick({
				reason,
				now: { wall: clock.wall, mono: clock.mono },
				signal: stop.signal,
			}),
		).finally(() => {
			done = true;
		});
		work.catch(() => {});
		for (let steps = 0; steps < 10_000; steps++) {
			await settle(1);
			if (done) return work;
			const next = this.#nextWait();
			if (next === undefined) throw new Error("The tick waits for nothing");
			clock.advance(next);
		}
		throw new Error("The tick never ended");
	}
	/** Moves the clock on, ending every wait at its own time. */
	async run(ms: number): Promise<void> {
		const end = this.clock.mono + ms;
		for (let steps = 0; steps < 100_000; steps++) {
			await settle(1);
			const next = this.#nextWait();
			if (next === undefined || this.clock.mono + next > end) {
				this.clock.advance(end - this.clock.mono);
				await settle(1);
				return;
			}
			this.clock.advance(next);
		}
		throw new Error("The loop never rests");
	}
	#nextWait(): number | undefined {
		const waits = this.clock.pending().map(({ dueMono }) => dueMono - this.clock.mono);
		return waits.length === 0 ? undefined : Math.max(0, Math.min(...waits));
	}

	#store(call: string): void {
		if (!this.gate.fresh) this.unguarded.push(call);
		this.gate.fresh = false;
		this.calls.push(call);
		this.clock.advance(this.storeMs);
		this.fault(call);
	}
	#due(item: StoredItem): DueItem {
		return dueItem(item, this.modes.get(item.accountId) ?? "full");
	}
	#live(): StoredItem[] {
		return [...this.items.values()].filter(({ state }) => live.has(state));
	}
	#listed(): StoredItem[] {
		return this.#live().filter(({ accountId }) => !this.silent.has(accountId));
	}
	#page(
		values: Iterable<string>,
		after: string | null,
	): { ids: readonly string[]; nextCursor: string | null } {
		const rest = [...new Set(values)].filter((id) => after === null || id > after).sort();
		const ids = rest.slice(0, this.pageSize);
		return { ids, nextCursor: rest.length > ids.length ? (ids.at(-1) ?? null) : null };
	}
	#move(item: StoredItem, state: StoredItem["state"], reason: string | null): true {
		item.state = state;
		item.reason = reason;
		item.version++;
		return true;
	}
}
