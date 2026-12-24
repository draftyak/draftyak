import { randomBytes } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import { createHubLifecycle } from "../../src/lifecycle/state.ts";
import {
	type ChannelSender,
	createNativeSender,
	createSendExecutor,
	type DueSend,
	type SendExecution,
	type SendExecutorOptions,
} from "../../src/outbox/executor.ts";
import { createNativeHttpSendTransport } from "../../src/outbox/http-send.ts";
import type { ClaimResult } from "../../src/outbox/scheduler-ports.ts";
import {
	type HoldClock,
	isBrokerDateSample,
	observeBrokerDate,
	PACING_MS,
} from "../../src/outbox/scheduler-rules.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";
import {
	addAccount,
	addItem,
	attemptState,
	itemState,
	openHub,
	type TestAccount,
	TestClaims,
	type TestHub,
	type TestSend,
	TestSender,
	TestSettlement,
} from "./executor-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});

/** Everything one run of the hub builds around an executor. */
function build(hub: TestHub, clock: FakeClock, accounts: readonly TestAccount[]) {
	const claims = new TestClaims(hub, accounts),
		settlement = new TestSettlement(hub),
		permits = { open: 0, given: 0 },
		lifecycle = {
			beginClaim: () => {
				permits.open++;
				permits.given++;
				return { release: () => void permits.open-- };
			},
		};
	const create = (options: Partial<SendExecutorOptions> = {}) =>
		createSendExecutor({
			store: hub.store,
			lifecycle,
			attempts: hub.attempts,
			claims,
			settlement,
			senders: {},
			clock,
			...options,
		});
	return { hub, claims, settlement, permits, create };
}
async function fixture(options: { fresh?: boolean } = {}) {
	const folder = mkdtempSync(path.join(os.tmpdir(), "draftyak-executor-")),
		masterKey = randomBytes(32),
		clock = new FakeClock(),
		hub = await openHub({ folder, masterKey, clock, create: true }),
		hubs = [hub];
	cleanup.push(() => {
		for (const open of hubs) open.close();
		rmSync(folder, { recursive: true, force: true });
	});
	const accounts: TestAccount[] = [],
		account = (kind: DueSend["kind"]): TestAccount => {
			const added = addAccount(hub, kind);
			accounts.push(added);
			return added;
		},
		email = account("email"),
		chat = account("chat"),
		run = build(hub, clock, accounts),
		sender = new TestSender(hub, hub.openLedger()),
		create = (more: Partial<SendExecutorOptions> = {}) =>
			run.create({ senders: { email: sender, chat: sender }, ...more }),
		executor = create();
	if (!options.fresh) clock.advance(PACING_MS.email);
	const { signal } = new AbortController();
	return {
		...run,
		clock,
		account,
		email,
		chat,
		sender,
		create,
		executor,
		signal,
		item: (owner: TestAccount, channel?: string) => addItem(hub, owner, channel),
		send: (due: DueSend) => executor.execute(due, signal),
		state: (due: DueSend) => [attemptState(hub, due), itemState(hub, due)],
		/** Moves the clock in small steps until the work has ended. */
		async drive<T>(work: Promise<T>): Promise<T> {
			let ended = false;
			const end = (): void => {
				ended = true;
			};
			work.then(end, end);
			for (let step = 0; step < 1_000; step++) {
				await settle();
				if (ended) return work;
				clock.advance(100);
			}
			throw new Error("DYTEST-drive");
		},
		/** The same files after the process has ended. */
		async restart() {
			for (const open of hubs) open.close();
			const next = await openHub({ folder, masterKey, clock });
			hubs.push(next);
			return build(next, clock, accounts);
		},
	};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const ended = (state: SendAttemptState, settled = true) => ({
	kind: "ended",
	settled,
	attempt: expect.objectContaining({ state }),
});
const refusal = (code: string) => expect.objectContaining({ code });
const aborted = (signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

describe("one send", () => {
	it("claims the item, sends it once and ends the attempt together with the item", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		let during: unknown, stored: unknown;
		f.sender.act = async (send) => {
			const end = send.start();
			during = [f.state(due), f.permits.open];
			end("SENT");
			stored = f.state(due);
		};
		const result = await f.send(due);
		expect(during).toEqual([["SENDING", "SENDING"], 1]);
		// The item had followed before the sender even answered.
		expect(stored).toEqual(["SENT", "SENT"]);
		expect(result).toEqual(ended("SENT"));
		if (result.kind !== "ended") throw new Error("DYTEST-result");
		expect(Object.isFrozen(result)).toBe(true);
		expect(f.claims.requests).toEqual([due.claim]);
		expect(f.sender.sends).toHaveLength(1);
		expect(f.sender.sends[0]).toMatchObject({
			attemptId: result.attempt.id,
			order: { retryAttempt: 0 },
		});
		expect(f.settlement.calls).toEqual([{ attemptId: result.attempt.id, state: "SENT" }]);
		expect(f.permits).toEqual({ open: 0, given: 1 });
		expect(getEventListeners(f.signal, "abort")).toEqual([]);
		f.hub.store.read((db) => f.hub.audit.verify(db));
	});

	it("starts one request for an item, however many calls and executors ask for it", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			other = f.create(),
			results = await Promise.all(
				[f.executor, other, f.executor, other].map((executor) => executor.execute(due, f.signal)),
			);
		expect(results.map(({ kind }) => kind)).toEqual(["ended", "busy", "busy", "busy"]);
		expect(f.claims.requests).toHaveLength(1);
		expect(f.sender.sends).toHaveLength(1);
		await expect(f.drive(other.execute(due, f.signal))).resolves.toEqual({
			kind: "refused",
			reason: "fenced",
		});
		expect(f.sender.sends).toHaveLength(1);
	});

	it.each(["SENT", "FAILED", "UNKNOWN"] as const)(
		"never repeats a request that ended %s, even if a claim offers its attempt again",
		async (outcome) => {
			const f = await fixture(),
				due = f.item(f.chat);
			f.sender.act = async (send) => {
				send.start()(outcome);
				throw new Error("DYTEST-connection");
			};
			const first = await f.send(due);
			expect(first).toEqual(ended(outcome));
			expect(f.state(due)).toEqual([outcome, outcome]);
			if (first.kind !== "ended") throw new Error("DYTEST-result");
			const { attempt } = first;
			f.claims.after = async () => ({
				kind: "claimed",
				attempt: { ...attempt, state: "ISSUED" },
			});
			await expect(f.drive(f.send(due))).resolves.toEqual(first);
			expect(f.sender.sends).toHaveLength(1);
			expect(f.settlement.calls).toHaveLength(1);
		},
	);

	it("stores an answer that comes after the item's deadline", async () => {
		const f = await fixture(),
			due = f.item(f.chat);
		f.sender.act = async (send) => {
			const end = send.start();
			f.clock.advance(180_000);
			end("SENT");
		};
		await expect(f.send(due)).resolves.toEqual(ended("SENT"));
		expect(f.clock.wall).toBeGreaterThan(due.claim.window.deliverBy);
		expect(f.state(due)).toEqual(["SENT", "SENT"]);
	});

	it.each<[string, SendAttemptState, (send: TestSend) => Promise<unknown>]>([
		["answers without a request", "NEEDS_REAPPROVAL", async () => ({ state: "SENT" })],
		["fails before its request", "NEEDS_REAPPROVAL", () => Promise.reject(new Error("DYTEST"))],
		["leaves its request open", "UNKNOWN", async (send) => void send.start()],
		[
			"fails during its request",
			"UNKNOWN",
			async (send) => {
				send.start();
				throw new Error("DYTEST");
			},
		],
	])("believes the stored attempt, not a sender that %s", async (_, state, act) => {
		const f = await fixture(),
			due = f.item(f.chat);
		f.sender.act = act;
		await expect(f.send(due)).resolves.toEqual(ended(state));
		expect(f.state(due)).toEqual([state, state]);
		expect(f.settlement.calls).toEqual([{ attemptId: f.sender.sends[0]?.attemptId, state }]);
		expect(f.permits.open).toBe(0);
	});

	it("ends an item whose ticket expired before its request", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		f.sender.act = async (send) => {
			f.clock.advance(180_000);
			send.start()("SENT");
		};
		await expect(f.send(due)).resolves.toEqual(ended("EXPIRED"));
		expect(f.state(due)).toEqual(["EXPIRED", "EXPIRED"]);
	});

	it("captures the item before it waits", async () => {
		const f = await fixture(),
			due = structuredClone(f.item(f.email)) as { claim: Record<string, unknown> } & DueSend,
			expected = structuredClone(due.claim),
			sending = f.send(due);
		Object.assign(due.claim, { outboxId: newId(), accountId: f.chat.id });
		await expect(sending).resolves.toEqual(ended("SENT"));
		expect(f.claims.requests).toEqual([expected]);
	});

	it("hands the claim the broker's own Date sample, not a copy", async () => {
		const f = await fixture(),
			{ claim, ...due } = f.item(f.email),
			{ wall, mono } = f.clock,
			second = observeBrokerDate({
				header: new Date(wall).toUTCString(),
				readId: newId(),
				accountId: f.email.id,
				requestWall: wall,
				requestMono: mono,
				responseWall: wall,
				responseMono: mono,
			});
		await f.send({ ...due, claim: { ...claim, from: "SCHEDULED", second } });
		expect(isBrokerDateSample(f.claims.requests[0]?.second)).toBe(true);
	});

	it("refuses a malformed item without reading its getters or claiming anything", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			getter = vi.fn(() => {
				throw new Error("DYTEST-getter");
			});
		for (const bad of [
			undefined,
			{ ...due, kind: "sms" },
			{ ...due, pacingKey: "" },
			{ ...due, pacingKey: "k".repeat(257) },
			{ ...due, pacingKey: [due.pacingKey] },
			{ ...due, extra: 1 },
			{ ...due, claim: { ...due.claim, outboxId: "DYTEST" } },
			{ ...due, claim: { ...due.claim, accountId: undefined } },
			{ ...due, claim: { ...due.claim, window: { notBefore: 0 } } },
			{ ...due, claim: new Proxy({ ...due.claim }, { ownKeys: getter }) },
			Object.defineProperty({ ...due }, "claim", { get: getter, enumerable: true }),
		])
			await expect(f.send(bad as DueSend)).rejects.toEqual(refusal("SEND_EXECUTOR_INPUT"));
		expect(getter).not.toHaveBeenCalled();
		expect(f.permits.given).toBe(0);
	});

	it("refuses an item whose channel has no sender before it is claimed", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			executor = f.create({ senders: { chat: f.sender } });
		await expect(executor.execute(due, f.signal)).rejects.toEqual(refusal("SEND_EXECUTOR_CHANNEL"));
		expect(f.permits.given).toBe(0);
		expect(itemState(f.hub, due)).toBe("APPROVED");
	});
});

describe("claims", () => {
	it.each<ClaimResult>([
		{ kind: "refused", reason: "voided" },
		{ kind: "refused", reason: "window" },
		{ kind: "busy", retryInMs: 7 },
	])("passes %o on and gives the permit back", async (answer) => {
		const f = await fixture(),
			due = f.item(f.email);
		await expect(
			f.create({ claims: { claim: async () => answer } }).execute(due, f.signal),
		).resolves.toEqual(answer);
		expect(f.permits).toEqual({ open: 0, given: 1 });
		expect(f.sender.sends).toEqual([]);
		expect(f.settlement.calls).toEqual([]);
	});

	it.each<[string, SendAttemptState, (f: Fixture, due: DueSend) => void]>([
		["from an earlier run", "NEEDS_REAPPROVAL", (f, due) => move(f, due, "NEEDS_REAPPROVAL")],
		["that was used already", "NEEDS_REAPPROVAL", (f, due) => move(f, due, "REDEEMED")],
		[
			"whose item is not SENDING",
			"NEEDS_REAPPROVAL",
			(f, due) =>
				void f.hub.store.write((tx) =>
					tx.run("UPDATE outbox SET state='CANCELLED' WHERE id=?", [due.claim.outboxId]),
				),
		],
	])("never sends an attempt %s", async (_, state, change) => {
		const f = await fixture(),
			due = f.item(f.email);
		f.claims.after = async (result) => {
			change(f, due);
			return result;
		};
		await expect(f.send(due)).resolves.toEqual(ended(state));
		expect(attemptState(f.hub, due)).toBe(state);
		expect(itemState(f.hub, due)).not.toBe("SENDING");
		expect(f.sender.sends).toEqual([]);
		expect(f.permits.open).toBe(0);
	});

	it.each(["id", "ticketId"] as const)(
		"never sends an attempt whose %s is not the stored one",
		async (field) => {
			const f = await fixture(),
				due = f.item(f.email);
			f.claims.after = async (result) =>
				result.kind === "claimed"
					? { ...result, attempt: { ...result.attempt, [field]: newId() } }
					: result;
			await expect(f.send(due)).resolves.toEqual(ended("NEEDS_REAPPROVAL"));
			expect(f.state(due)).toEqual(["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL"]);
			expect(f.sender.sends).toEqual([]);
		},
	);

	it("never sends for another account than the one it was asked for", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			executor = f.create({
				claims: {
					claim: (request, signal) => f.claims.claim({ ...request, accountId: f.chat.id }, signal),
				},
			});
		await expect(executor.execute(due, f.signal)).resolves.toEqual(ended("NEEDS_REAPPROVAL"));
		expect(f.sender.sends).toEqual([]);
	});

	it("refuses a claim that stored nothing", async () => {
		const f = await fixture(),
			attempt = { id: newId(), outboxId: newId(), ticketId: newId(), updatedAt: 1 },
			made: ClaimResult = { kind: "claimed", attempt: { ...attempt, state: "ISSUED" } };
		for (const claim of [async () => made, () => Promise.reject(new Error("DYTEST-private"))]) {
			const due = f.item(f.email);
			await expect(f.create({ claims: { claim } }).execute(due, f.signal)).rejects.toMatchObject({
				code: "SEND_EXECUTOR_CLAIM",
				message: "SEND_EXECUTOR_CLAIM",
			});
			expect(f.state(due)).toEqual([undefined, "APPROVED"]);
		}
		expect(f.permits).toEqual({ open: 0, given: 2 });
		expect(f.sender.sends).toEqual([]);
	});

	it("ends the item of a claim that failed after its commit", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		f.claims.after = () => Promise.reject(new Error("DYTEST-late"));
		await expect(f.send(due)).resolves.toEqual(ended("NEEDS_REAPPROVAL"));
		expect(f.state(due)).toEqual(["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL"]);
		expect(f.sender.sends).toEqual([]);
	});

	it("tells a slow claim to stop but does not lose what it still claims", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		let limit: AbortSignal | undefined;
		f.claims.before = async (_, signal) => {
			limit = signal;
			await f.clock.after(6_000);
		};
		const sending = f.send(due);
		await settle();
		f.clock.advance(4_900);
		await settle();
		expect(limit?.aborted).toBe(false);
		f.clock.advance(100);
		await settle();
		expect(limit?.aborted).toBe(true);
		await expect(f.drive(sending)).resolves.toEqual(ended("SENT"));
		expect(f.sender.sends).toHaveLength(1);
	});

	it.each(["caller", "hub"])("tells a running claim that the %s stops", async (who) => {
		const f = await fixture(),
			caller = new AbortController();
		let told: boolean | undefined, drained: Promise<void> | undefined;
		const executor = f.create({
			claims: {
				claim: async (_, signal) => {
					if (who === "caller") caller.abort();
					else drained = executor.drain();
					told = signal.aborted;
					return { kind: "busy", retryInMs: 1 };
				},
			},
		});
		await expect(executor.execute(f.item(f.email), caller.signal)).resolves.toMatchObject({
			kind: "busy",
		});
		await drained;
		expect(told).toBe(true);
	});

	it.each([
		["cannot limit the claim", false, "SEND_EXECUTOR_CLAIM", 1],
		["cannot wait for the pace", true, "SEND_EXECUTOR_CLOCK", 0],
	])("claims nothing, and keeps no permit, when the clock %s", async (_, fresh, code, given) => {
		const f = await fixture({ fresh }),
			executor = f.create({
				clock: {
					wallMs: () => f.clock.wallMs(),
					monotonicMs: () => f.clock.monotonicMs(),
					after: () => {
						throw new Error("DYTEST-clock");
					},
				},
			});
		await expect(executor.execute(f.item(f.email), f.signal)).rejects.toEqual(refusal(code));
		expect(f.claims.requests).toEqual([]);
		expect(f.permits).toEqual({ open: 0, given });
	});

	it("claims only with the hub's permit and holds it until the end is stored", async () => {
		const f = await fixture(),
			lifecycle = createHubLifecycle({ clock: f.clock }),
			executor = f.create({ lifecycle }),
			due = f.item(f.email),
			answer = Promise.withResolvers<void>();
		await expect(executor.execute(due, f.signal)).rejects.toEqual(refusal("HUB_LOCKED"));
		await lifecycle.unlock(async () => ({ close: () => undefined }));
		f.sender.act = async (send) => {
			const end = send.start();
			await answer.promise;
			end("SENT");
		};
		const sending = executor.execute(due, f.signal);
		await settle();
		let quiet: unknown;
		const maintenance = lifecycle.enterMaintenance().then((lease) => {
			quiet = f.state(due);
			return lease;
		});
		await settle();
		expect(quiet).toBeUndefined();
		await expect(executor.execute(f.item(f.chat), f.signal)).rejects.toEqual(
			refusal("HUB_MAINTENANCE"),
		);
		answer.resolve();
		const lease = await maintenance;
		expect(quiet).toEqual(["SENT", "SENT"]);
		await expect(sending).resolves.toEqual(ended("SENT"));
		lease.release();
		void lifecycle.stop("test");
		await expect(executor.execute(f.item(f.chat), f.signal)).rejects.toEqual(
			refusal("HUB_STOPPING"),
		);
		expect(f.claims.requests).toHaveLength(1);
	});
});
function move(f: Fixture, due: DueSend, state: SendAttemptState): void {
	f.hub.attempts.write((tx) => {
		const row = f.hub.attempts.find(tx, "outbox_id", due.claim.outboxId);
		if (!row) throw new Error("DYTEST-attempt");
		f.hub.attempts.transition(tx, row, state);
	});
}

describe("pacing", () => {
	it("keeps the pace of one account while other accounts go on", async () => {
		const f = await fixture(),
			from = f.clock.mono,
			mail = [f.item(f.email), f.item(f.email)],
			chat = [f.item(f.chat, "C1"), f.item(f.chat, "C1"), f.item(f.chat, "C2")];
		f.sender.act = async (send) => {
			const end = send.start();
			await f.clock.after(500);
			end("SENT");
		};
		// Two executors share one pace.
		const other = f.create(),
			results = await f.drive(
				Promise.all(
					[...mail, ...chat].map((due, index) =>
						(index % 2 ? other : f.executor).execute(due, f.signal),
					),
				),
			),
			starts = results.map((result) => {
				const id = result.kind === "ended" ? result.attempt.id : undefined;
				return (f.sender.sends.find((send) => send.attemptId === id)?.startedMono ?? 0) - from;
			});
		// Every send takes 500 ms, and its key rests from its end. Another channel needs no rest.
		expect(starts).toEqual([0, 2_500, 0, 1_500, 2_000]);
	});

	it("waits the longest pace before the first send of a run", async () => {
		const f = await fixture({ fresh: true }),
			from = f.clock.mono,
			due = f.item(f.chat);
		expect(f.executor.pacingReleaseMono(due.pacingKey)).toBe(from + PACING_MS.email);
		await expect(f.drive(f.send(due))).resolves.toEqual(ended("SENT"));
		expect(f.sender.sends[0]?.startedMono).toBe(from + PACING_MS.email);
	});

	it("tells the scheduler when an account may send again", async () => {
		const f = await fixture(),
			holds: Pick<HoldClock, "pacingReleaseMono"> = f.executor,
			[mail, chat] = [f.item(f.email), f.item(f.chat)];
		await Promise.all([f.send(mail), f.send(chat)]);
		expect(holds.pacingReleaseMono(mail.pacingKey)).toBe(f.clock.mono + PACING_MS.email);
		expect(holds.pacingReleaseMono(chat.pacingKey)).toBe(f.clock.mono + PACING_MS.chat);
		expect(holds.pacingReleaseMono(newId())).toBeLessThanOrEqual(f.clock.mono);
	});

	it("rests only after a request", async () => {
		const f = await fixture(),
			executor = f.create({ claims: { claim: async () => ({ kind: "busy", retryInMs: 1 }) } }),
			due = f.item(f.email);
		await executor.execute(due, f.signal);
		await expect(f.send(due)).resolves.toEqual(ended("SENT"));
	});

	it("runs eight accounts at once and asks a ninth to come back", async () => {
		const f = await fixture(),
			answer = Promise.withResolvers<void>();
		f.sender.act = async (send) => {
			const end = send.start();
			await answer.promise;
			end("SENT");
		};
		const running = Array.from({ length: 8 }, () => f.send(f.item(f.account("chat"))));
		await settle();
		expect(f.sender.sends).toHaveLength(8);
		const ninth = f.item(f.email);
		await expect(f.create().execute(ninth, f.signal)).resolves.toEqual({
			kind: "busy",
			retryInMs: 1_000,
		});
		expect(f.permits.given).toBe(8);
		answer.resolve();
		await Promise.all(running);
		await expect(f.send(ninth)).resolves.toEqual(ended("SENT"));
	});

	it.each([Number.NaN, Number.POSITIVE_INFINITY])(
		"refuses while the clock reads %s",
		async (now) => {
			const f = await fixture(),
				due = f.item(f.email);
			f.clock.mono = now;
			await expect(f.send(due)).rejects.toEqual(refusal("SEND_EXECUTOR_CLOCK"));
			expect(() => f.create()).toThrowError(refusal("SEND_EXECUTOR_CLOCK"));
			expect(f.permits.given).toBe(0);
		},
	);
});

describe("stop", () => {
	it("starts nothing once it is stopped", async () => {
		const f = await fixture(),
			answer = Promise.withResolvers<void>(),
			waiting = f.item(f.chat);
		await f.send(f.item(f.chat));
		f.sender.act = async (send) => {
			const end = send.start();
			await answer.promise;
			end("SENT");
		};
		const running = f.send(f.item(f.email)),
			refused = [f.send(f.item(f.email)), f.send(waiting)].map((work) =>
				expect(work).rejects.toEqual(refusal("SEND_EXECUTOR_STOPPED")),
			);
		await settle();
		const drained = f.executor.drain();
		// The one that waits for its pace gives up at once, the queued one when its turn comes.
		await refused[1];
		await expect(f.send(waiting)).rejects.toEqual(refusal("SEND_EXECUTOR_STOPPED"));
		answer.resolve();
		await Promise.all([running, drained, ...refused]);
		expect(f.claims.requests).toHaveLength(2);
		expect(f.sender.sends).toHaveLength(2);
		expect(itemState(f.hub, waiting)).toBe("APPROVED");
	});

	it("waits for a running request and its stored end", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			answer = Promise.withResolvers<void>();
		f.sender.act = async (send) => {
			const end = send.start();
			await answer.promise;
			end("SENT");
		};
		const sending = f.send(due);
		await settle();
		let drained: unknown;
		const drain = f.executor.drain().then(() => {
			drained = f.state(due);
		});
		f.clock.advance(7_900);
		await settle();
		expect(drained).toBeUndefined();
		expect(f.sender.sends[0]?.signal.aborted).toBe(false);
		answer.resolve();
		await drain;
		expect(drained).toEqual(["SENT", "SENT"]);
		await expect(sending).resolves.toEqual(ended("SENT"));
	});

	it("ends an item that was claimed while it stopped, without a request", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		let drained: Promise<void> | undefined;
		f.claims.after = async (result) => {
			drained = f.executor.drain();
			return result;
		};
		await expect(f.send(due)).resolves.toEqual(ended("NEEDS_REAPPROVAL"));
		await drained;
		expect(f.state(due)).toEqual(["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL"]);
		expect(f.sender.sends).toEqual([]);
	});

	it("stops a sender that has not used its ticket yet", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		f.sender.act = async (send) => {
			await f.clock.after(5_000, send.signal);
			send.start()("SENT");
		};
		const sending = f.send(due);
		await settle();
		await f.executor.drain();
		await expect(sending).resolves.toEqual(ended("NEEDS_REAPPROVAL"));
		expect(f.state(due)).toEqual(["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL"]);
	});

	it("cuts a request that runs on, and ends within ten seconds", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			from = f.clock.mono;
		f.sender.act = async (send) => {
			const end = send.start();
			await aborted(send.signal);
			end("UNKNOWN");
		};
		const sending = f.send(due);
		await settle();
		await f.drive(f.executor.drain());
		expect(f.clock.mono - from).toBe(8_000);
		await expect(sending).resolves.toEqual(ended("UNKNOWN"));
		expect(f.state(due)).toEqual(["UNKNOWN", "UNKNOWN"]);
	});

	it("reports a sender that ignores the cut and still stores its late answer", async () => {
		const f = await fixture(),
			due = f.item(f.email),
			answer = Promise.withResolvers<void>(),
			from = f.clock.mono;
		f.sender.act = async (send) => {
			const end = send.start();
			await answer.promise;
			end("SENT");
		};
		const sending = f.send(due);
		await settle();
		await expect(f.drive(f.executor.drain())).rejects.toEqual(refusal("SEND_EXECUTOR_BUSY"));
		expect(f.clock.mono - from).toBe(10_000);
		expect(f.permits.open).toBe(1);
		answer.resolve();
		await expect(sending).resolves.toEqual(ended("SENT"));
		await f.executor.drain();
		expect(f.permits.open).toBe(0);
	});

	it("lets a caller give up the wait and the claim, but never a request", async () => {
		const f = await fixture(),
			caller = new AbortController(),
			due = f.item(f.email),
			next = f.item(f.email);
		let gone: unknown;
		f.sender.act = async (send) => {
			const end = send.start();
			caller.abort();
			// A caller that is gone already does not wait for its turn.
			gone = await Promise.race([
				f.executor.execute(next, AbortSignal.abort()).catch((error: unknown) => error),
				settle(),
			]);
			end(send.signal.aborted ? "UNKNOWN" : "SENT");
		};
		const sending = f.executor.execute(due, caller.signal),
			waiting = f.executor.execute(f.item(f.email), caller.signal);
		await expect(sending).resolves.toEqual(ended("SENT"));
		expect(gone).toEqual(refusal("SEND_EXECUTOR_STOPPED"));
		await expect(waiting).rejects.toEqual(refusal("SEND_EXECUTOR_STOPPED"));
		expect(f.claims.requests).toHaveLength(1);
		expect(itemState(f.hub, next)).toBe("APPROVED");
	});
});

describe("items that cannot follow", () => {
	it.each<[string, (f: Fixture) => Partial<SendExecutorOptions>]>([
		[
			"throws",
			(f) => {
				f.settlement.last = () => {
					throw new Error("DYTEST-settle");
				};
				return {};
			},
		],
		[
			"is asynchronous",
			(f) => {
				f.settlement.last = () => Promise.reject(new Error("DYTEST-settle"));
				return {};
			},
		],
		["does nothing", () => ({ settlement: { settle: () => undefined } })],
	])(
		"keeps how the attempt ended when settling %s, and settles at the next start",
		async (_, use) => {
			const f = await fixture(),
				due = f.item(f.email);
			await expect(f.create(use(f)).execute(due, f.signal)).resolves.toEqual(ended("SENT", false));
			expect(f.state(due)).toEqual(["SENT", "SENDING"]);
			expect(f.permits.open).toBe(0);
			const next = await f.restart();
			next.create();
			expect([attemptState(next.hub, due), itemState(next.hub, due)]).toEqual(["SENT", "SENT"]);
		},
	);

	it("closes an open attempt alone when its item cannot follow", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		f.sender.act = async (send) => void send.start();
		f.settlement.last = () => {
			throw new Error("DYTEST-settle");
		};
		await expect(f.send(due)).resolves.toEqual(ended("UNKNOWN", false));
		expect(f.state(due)).toEqual(["UNKNOWN", "SENDING"]);
		expect(f.permits.open).toBe(0);
	});

	it.each<[string, SendAttemptState, number, (f: Fixture) => void]>([
		[
			"before its request",
			"NEEDS_REAPPROVAL",
			0,
			(f) => {
				f.claims.after = async (result) => {
					f.hub.store.close();
					return result;
				};
			},
		],
		[
			"during its request",
			"UNKNOWN",
			1,
			(f) => {
				f.sender.act = async (send) => {
					send.start();
					f.hub.store.close();
				};
			},
		],
	])("keeps the permit when the store is lost %s", async (_, state, sends, lose) => {
		const f = await fixture(),
			due = f.item(f.email);
		lose(f);
		await expect(f.send(due)).rejects.toEqual(refusal("SEND_EXECUTOR_STORE"));
		expect(f.sender.sends).toHaveLength(sends);
		expect(f.permits.open).toBe(1);
		const next = await f.restart();
		next.create();
		expect([attemptState(next.hub, due), itemState(next.hub, due)]).toEqual([state, state]);
	});
});

describe("start", () => {
	it.each([true, false])(
		"ends every item an earlier run left in SENDING (ledger first: %s)",
		async (ledgerFirst) => {
			const f = await fixture(),
				left: [SendAttemptState[], SendAttemptState][] = [
					[[], "NEEDS_REAPPROVAL"],
					[["REDEEMED"], "NEEDS_REAPPROVAL"],
					[["REDEEMED", "SENDING"], "UNKNOWN"],
					[["REDEEMED", "SENDING", "UNKNOWN"], "UNKNOWN"],
					[["REDEEMED", "SENDING", "FAILED"], "FAILED"],
					[["REDEEMED", "SENDING", "SENT"], "SENT"],
				],
				items: DueSend[] = [];
			for (const [moves] of left) {
				const due = f.item(f.chat);
				items.push(due);
				await f.claims.claim(due.claim, f.signal);
				for (const state of moves) move(f, due, state);
			}
			const approved = f.item(f.chat),
				next = await f.restart();
			if (ledgerFirst) next.hub.openLedger();
			const executor = next.create();
			expect(items.map((due) => [attemptState(next.hub, due), itemState(next.hub, due)])).toEqual(
				left.map(([, end]) => [end, end]),
			);
			expect(itemState(next.hub, approved)).toBe("APPROVED");
			expect(next.settlement.calls).toHaveLength(left.length);
			next.hub.store.read((db) => next.hub.audit.verify(db));
			next.create();
			expect(next.settlement.calls).toHaveLength(left.length);
			await executor.drain();
		},
	);

	it("leaves an item alone that another executor is sending", async () => {
		const f = await fixture(),
			due = f.item(f.email);
		f.sender.act = async (send) => {
			const end = send.start();
			f.create();
			end("SENT");
		};
		await expect(f.send(due)).resolves.toEqual(ended("SENT"));
		expect(f.settlement.calls).toHaveLength(1);
	});

	it("reads past one page", async () => {
		const f = await fixture(),
			items = Array.from({ length: 101 }, () => f.item(f.chat));
		for (const due of items) await f.claims.claim(due.claim, f.signal);
		const next = await f.restart();
		next.create();
		expect(new Set(items.map((due) => itemState(next.hub, due)))).toEqual(
			new Set(["NEEDS_REAPPROVAL"]),
		);
	});

	it("refuses to start while an item cannot end", async () => {
		const f = await fixture(),
			settling = f.item(f.chat);
		await f.claims.claim(settling.claim, f.signal);
		const next = await f.restart();
		next.settlement.last = () => {
			throw new Error("DYTEST-settle");
		};
		expect(() => next.create()).toThrowError(refusal("SEND_EXECUTOR_STORE"));
		next.settlement.last = () => undefined;
		next.create();
		for (const orphan of [newId(), "DYTEST-not-an-id"]) {
			next.hub.store.write((tx) =>
				tx.run("INSERT INTO outbox(id,state) VALUES(?,'SENDING')", [orphan]),
			);
			expect(() => next.create()).toThrowError(refusal("SEND_EXECUTOR_STORE"));
			next.hub.store.write((tx) => tx.run("DELETE FROM outbox WHERE id=?", [orphan]));
		}
		expect(() => next.create()).not.toThrow();
	});

	it("refuses the attempts of another store", async () => {
		const [f, other] = [await fixture(), await fixture()];
		expect(() => f.create({ attempts: other.hub.attempts })).toThrowError(
			refusal("SEND_EXECUTOR_STORE"),
		);
	});
});

describe("senders", () => {
	it("takes a channel's own sender with its own report and settlement", () => {
		interface OwnSender {
			send(
				attemptId: string,
				order: {
					readonly retryAttempt: number;
					readonly within?: (tx: SqlTransaction, send: { readonly state: string }) => void;
				},
				signal: AbortSignal,
			): Promise<{ readonly state: "SENT" | "UNKNOWN" }>;
			close(): void;
			drain(): Promise<void>;
		}
		const own: OwnSender = {
				send: async () => ({ state: "UNKNOWN" }),
				close: () => undefined,
				drain: async () => undefined,
			},
			sender: ChannelSender = own;
		expect(sender).toBe(own);
	});

	/** The test process answers no name lookup, so no request gets as far as its first byte. */
	function nativeSender(f: Fixture) {
		const ledger = f.hub.openLedger(),
			transport = createNativeHttpSendTransport({
				ledger,
				vault: f.hub.vault,
				networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			});
		return {
			transport,
			native: createNativeSender({ ledger, attempts: f.hub.attempts, transport }),
		};
	}

	it("joins the item to the write of the hub's own sender, which uses an attempt once", async () => {
		const f = await fixture(),
			{ native, transport } = nativeSender(f),
			claimed = await f.claims.claim(f.item(f.email).claim, f.signal);
		if (claimed.kind !== "claimed") throw new Error("DYTEST-claim");
		const { id } = claimed.attempt,
			seen: unknown[] = [],
			order = {
				retryAttempt: 0,
				within: (tx: SqlTransaction) => {
					seen.push(f.hub.attempts.find(tx, "id", id)?.state);
				},
			};
		await native.send(id, order, f.signal);
		expect(seen).toEqual(["FAILED"]);
		for (const used of [id, newId()])
			await expect(native.send(used, order, f.signal)).rejects.toEqual(
				refusal("SEND_EXECUTOR_CLAIM"),
			);
		expect(seen).toHaveLength(1);
		transport.close();
		await transport.drain();
	});

	it("ends FAILED through the hub's transport when nothing was written", async () => {
		const f = await fixture(),
			{ native, transport } = nativeSender(f),
			executor = f.create({ senders: { email: native, chat: native } }),
			sent = [f.item(f.email), f.item(f.chat)],
			results: SendExecution[] = await Promise.all(
				sent.map((due) => executor.execute(due, f.signal)),
			);
		expect(results).toEqual([ended("FAILED"), ended("FAILED")]);
		expect(sent.map(f.state)).toEqual([
			["FAILED", "FAILED"],
			["FAILED", "FAILED"],
		]);
		expect(f.settlement.calls.map(({ state }) => state)).toEqual(["FAILED", "FAILED"]);

		transport.close();
		const late = f.item(f.email);
		await expect(f.drive(executor.execute(late, f.signal))).resolves.toEqual(
			ended("NEEDS_REAPPROVAL"),
		);
		expect(f.state(late)).toEqual(["NEEDS_REAPPROVAL", "NEEDS_REAPPROVAL"]);
		await executor.drain();
		await transport.drain();
	});
});
