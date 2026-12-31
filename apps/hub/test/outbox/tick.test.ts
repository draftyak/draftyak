import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PreclaimObservation, PreflightResult } from "../../src/outbox/scheduler-ports.ts";
import {
	checkClaimWindow,
	isBrokerDateSample,
	secondClock,
} from "../../src/outbox/scheduler-rules.ts";
import { scheduleAt } from "../../src/outbox/scheduler-time.ts";
import type { DueItems } from "../../src/outbox/tick.ts";
import { ACCOUNT_A, ACCOUNT_B, observe, settle, ulidFor } from "./scheduler-fixture.ts";
import { MINUTE, type Refusal, SECOND, START, TickHub } from "./tick-fixture.ts";

const LEAD = 15 * MINUTE;
const kinds = (hub: TickHub) =>
	hub.body.holds().map(({ kind, scope, outboxId }) => [kind, scope, outboxId]);

describe("a due item", () => {
	it("is sent once, after the check of its account and its own read", async () => {
		const hub = new TickHub();
		const item = hub.add({ watermark: 5_000_000 });
		hub.newestInbound = "5000";
		await hub.tick("start");
		await hub.tick("wake");

		expect(hub.checks).toMatchObject([
			{ accountId: ACCOUNT_A, outboxIds: [item.id], earliestNotBefore: item.notBefore },
		]);
		expect(hub.reads).toMatchObject([
			{ outboxId: item.id, accountId: ACCOUNT_A, kind: "email", inboundWatermark: 5_000_000 },
		]);
		expect(hub.claims).toHaveLength(1);
		const request = hub.claims[0]?.request;
		const { wall = 0, mono = 0 } = hub.claims[0] ?? {};
		const window = { notBefore: item.notBefore, deliverBy: item.deliverBy };
		const second = secondClock(request?.second, { wall, mono }, ACCOUNT_A);
		expect(request).toMatchObject({
			outboxId: item.id,
			accountId: ACCOUNT_A,
			from: "SCHEDULED",
			window,
			newestInbound: "5000",
		});
		// The claim compares its own clock with these two, so that none can be set back.
		expect({ ok: true, ...request?.checked }).toEqual(checkClaimWindow(window, wall, second));
		expect(isBrokerDateSample(request?.second)).toBe(true);
		expect(request?.second?.readId).toBe(hub.reads[0]?.readId);
		expect(hub.reads[0]?.readId).not.toBe(hub.checks[0]?.readId);
		expect(hub.sent).toEqual([item.id]);
		expect(hub.body.holds()).toEqual([]);
		expect(hub.unguarded).toEqual([]);
	});

	it("goes out on the hub clock alone when it is an immediate one", async () => {
		const hub = new TickHub();
		const item = hub.add({ state: "APPROVED" });
		await hub.tick();
		expect([hub.checks, hub.reads]).toEqual([[], []]);
		expect(hub.claims).toMatchObject([
			{
				request: {
					outboxId: item.id,
					from: "APPROVED",
					second: null,
					checked: { early: START, late: START },
					newestInbound: null,
				},
			},
		]);
		expect(hub.sent).toEqual([item.id]);
	});

	it("is tried again at the time its row names, inside its signed window", async () => {
		const hub = new TickHub();
		const item = hub.add({
			state: "RETRY_WAIT",
			notBefore: START - MINUTE,
			retryAt: START + 9 * SECOND,
		});
		expect(await hub.tick()).toBe(9 * SECOND);
		expect(hub.reads).toEqual([]);
		hub.clock.advance(9 * SECOND);
		await hub.tick();
		expect(hub.reads).toHaveLength(1);
		expect(hub.claims).toMatchObject([
			{
				request: {
					outboxId: item.id,
					from: "RETRY_WAIT",
					window: { notBefore: item.notBefore, deliverBy: item.deliverBy },
				},
			},
		]);
	});

	it("needs approval again after a new reply, unless its owner chose to send anyway", async () => {
		const hub = new TickHub();
		hub.newestInbound = String(START);
		const asks = hub.add({ watermark: (START - 1) * 1_000 });
		const goes = hub.add({ accountId: ACCOUNT_B, holdIfNewInbound: false, watermark: 0 });
		await hub.tick();
		expect(asks).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "new_reply" });
		expect(hub.claims).toMatchObject([
			{ request: { outboxId: goes.id, newestInbound: String(START) } },
		]);
	});

	it("needs approval again after its chat channel changed", async () => {
		const hub = new TickHub();
		const item = hub.add({ channel: "C1" });
		hub.read = (target, signal) => hub.observation(target, signal, { facts: "changed" });
		await hub.tick();
		expect(hub.reads).toMatchObject([{ kind: "chat", chat: { channelId: "C1" } }]);
		expect(item).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "channel_changed" });
		expect(hub.claims).toEqual([]);
	});

	it("is held while its account isn't available, until that is or the item is missed", async () => {
		const hub = new TickHub();
		const missed = hub.add({ deliverBy: START + 2 * MINUTE });
		const sent = hub.add();
		const immediate = hub.add({ accountId: ACCOUNT_B, state: "APPROVED" });
		hub.modes.set(ACCOUNT_A, "unavailable").set(ACCOUNT_B, "unavailable");
		hub.loop.start();
		await hub.run(MINUTE);
		const held = [immediate, missed, sent].map(({ id }) => ["account", "item", id]);
		expect(new Set(kinds(hub))).toEqual(new Set(held));
		await hub.run(2 * MINUTE);
		expect(missed).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		expect([hub.told.length, hub.checks, hub.reads, hub.claims]).toEqual([3, [], [], []]);
		// The page has said that they can't go, so none of them is read again.
		expect(hub.calls.filter((call) => call.startsWith("item "))).toEqual([]);
		hub.modes.clear();
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(new Set(hub.sent)).toEqual(new Set([immediate.id, sent.id]));
		expect([hub.body.holds(), hub.errors, hub.unguarded]).toEqual([[], [], []]);
	});

	it("needs approval again after its account was read-only, also once that may send", async () => {
		const hub = new TickHub();
		const items = [hub.add(), hub.add({ accountId: ACCOUNT_B, state: "APPROVED" })];
		hub.modes.set(ACCOUNT_A, "read_only").set(ACCOUNT_B, "read_only");
		await hub.tick();
		for (const item of items)
			expect(item).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "policy" });
		hub.modes.clear();
		hub.clock.advance(15 * SECOND);
		await hub.tick();
		expect([hub.checks, hub.reads, hub.claims]).toEqual([[], [], []]);
		expect([hub.told, hub.body.holds(), hub.errors, hub.unguarded]).toEqual([[], [], [], []]);
	});

	it("is held when a read-only account's item can't be ended, and is ended later", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.modes.set(ACCOUNT_A, "read_only");
		hub.fault = (call) => {
			if (call.startsWith("end ")) throw new Error("busy store");
		};
		await hub.tick();
		expect([kinds(hub), item.state]).toEqual([[["data", "item", item.id]], "SCHEDULED"]);
		hub.fault = () => {};
		hub.clock.advance(15 * SECOND);
		await hub.tick();
		expect(item).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "policy" });
		expect([hub.claims, hub.body.holds()]).toEqual([[], []]);
	});

	it("is held when its channel has no hooks", async () => {
		const hub = new TickHub((options) => ({ ...options, channels: {} }));
		const item = hub.add({ state: "APPROVED" });
		await hub.tick();
		expect(kinds(hub)).toEqual([["account", "item", item.id]]);
		expect(hub.claims).toEqual([]);
	});

	it("is left alone when it or the mode of its account changes during its read", async () => {
		const hub = new TickHub();
		const changing = hub.add();
		const closing = hub.add({ accountId: ACCOUNT_B });
		hub.read = async (target, signal) => {
			const observation = await hub.observation(target, signal);
			if (target.outboxId === changing.id) changing.version++;
			else hub.modes.set(ACCOUNT_B, "read_only");
			return observation;
		};
		expect(await hub.tick()).toBe(15_000);
		expect([hub.reads.length, hub.claims, hub.body.holds()]).toEqual([2, [], []]);
		expect([changing.state, closing.state]).toEqual(["SCHEDULED", "SCHEDULED"]);
		await hub.tick();
		expect(changing.state).toBe("SCHEDULED");
		expect(closing).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "policy" });
		expect([hub.claims, hub.body.holds()]).toEqual([[], []]);
	});
});

describe("the two clocks", () => {
	it("never ask for a claim outside the window, and do ask when both are inside it", {
		timeout: 60_000,
	}, async () => {
		let claimed = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					hubError: fc.oneof(
						fc.integer({ min: -100_000, max: 100_000 }),
						fc.constantFrom(-121_001, -120_000, 120_000, 121_001),
						fc.integer({ min: -10 * MINUTE, max: 10 * MINUTE }),
					),
					startsIn: fc.integer({ min: -2 * MINUTE, max: 2 * MINUTE }),
					length: fc.integer({ min: 20 * SECOND, max: 5 * MINUTE }),
					latency: fc.integer({ min: 0, max: 9_900 }),
					failures: fc.integer({ min: 0, max: 3 }),
				}),
				async ({ hubError, startsIn, length, latency, failures }) => {
					const hub = new TickHub();
					hub.clock.wall += hubError;
					hub.latency = latency;
					const notBefore = START + startsIn;
					const item = hub.add({ notBefore, deliverBy: notBefore + length });
					hub.read = async (target, signal) => {
						if (hub.reads.length <= failures) throw new Error("offline");
						return hub.observation(target, signal);
					};
					hub.loop.start();
					await hub.run(Math.abs(hubError) + startsIn + length + MINUTE);
					await hub.loop.stop();
					for (const { wall, provider } of hub.claims)
						for (const now of [wall, provider]) {
							expect(now).toBeGreaterThanOrEqual(item.notBefore);
							expect(now).toBeLessThanOrEqual(item.deliverBy);
						}
					expect(hub.claims.length).toBeLessThanOrEqual(1);
					const shared = length - Math.abs(hubError);
					const usable = Math.min(shared, startsIn + length, startsIn + length - hubError);
					if (Math.abs(hubError) <= 110_000 && usable > (failures + 2) * 26 * SECOND) {
						expect(item.state).toBe("SENDING");
						claimed++;
					} else if (hub.claims.length === 0) expect(item.state).toBe("NEEDS_REAPPROVAL");
				},
			),
			{ numRuns: 150 },
		);
		expect(claimed).toBeGreaterThan(10);
	});

	it("hold the account while the hub clock is wrong, and send once it is right again", async () => {
		const hub = new TickHub();
		const item = hub.add({ notBefore: START + 30 * MINUTE });
		hub.loop.start();
		await hub.run(MINUTE);
		hub.clock.wall += 30 * MINUTE;
		await hub.run(2 * MINUTE);
		expect(kinds(hub)).toEqual([["skew", "account", null]]);
		expect(hub.claims).toEqual([]);

		hub.clock.wall -= 30 * MINUTE;
		await hub.run(27 * MINUTE - SECOND);
		expect([hub.claims, hub.body.holds()]).toEqual([[], []]);
		await hub.run(5 * SECOND);
		await hub.loop.stop();
		expect(item.state).toBe("SENDING");
	});

	it("hold every item of the account after one read", async () => {
		const hub = new TickHub();
		hub.add();
		hub.add();
		hub.check = async () => ({ ok: true });
		hub.providerOffset = 5 * MINUTE;
		hub.loop.start();
		await hub.run(14 * SECOND);
		expect(hub.reads).toHaveLength(1);
		await hub.run(14 * SECOND);
		await hub.loop.stop();
		expect(hub.reads).toHaveLength(2);
		expect(kinds(hub)).toEqual([["skew", "account", null]]);
	});

	it("send late but inside the window when the hub clock was set back for a while", async () => {
		const hub = new TickHub();
		const item = hub.add({ notBefore: START + MINUTE });
		hub.loop.start();
		await hub.run(30 * SECOND);
		hub.clock.wall -= 60 * MINUTE;
		await hub.run(5 * MINUTE);
		expect(hub.claims).toEqual([]);
		hub.clock.wall += 60 * MINUTE;
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(hub.claims).toHaveLength(1);
		expect(hub.claims[0]?.provider).toBeLessThan(item.deliverBy);
	});

	it("wait for a provider clock that is a little behind", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.providerOffset = -5 * SECOND;
		const wait = await hub.tick();
		expect(wait).toBeGreaterThanOrEqual(4 * SECOND);
		expect(wait).toBeLessThanOrEqual(6 * SECOND);
		expect([hub.claims, hub.body.holds()]).toEqual([[], []]);
		hub.clock.advance(wait);
		await hub.tick();
		expect(hub.claims[0]?.provider).toBeGreaterThanOrEqual(item.notBefore);
	});

	it("never send what the provider's clock has missed, and end it when the hub's clock agrees", async () => {
		const hub = new TickHub();
		const item = hub.add({ notBefore: START - MINUTE, deliverBy: START + 30 * SECOND });
		hub.providerOffset = MINUTE;
		hub.loop.start();
		await hub.run(20 * SECOND);
		expect(item.state).toBe("SCHEDULED");
		expect(hub.reads).toHaveLength(2);
		await hub.run(30 * SECOND);
		await hub.loop.stop();
		expect(item).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		expect(hub.claims).toEqual([]);
	});

	it("follow the wall time that the owner chose through a clock change", async () => {
		// New York goes from UTC-4 to UTC-5 at 06:00Z that day.
		const { notBefore } = scheduleAt({
			wall: "2026-11-01T09:00",
			zone: "America/New_York",
			latenessSec: 900,
			holdIfNewInbound: true,
		});
		const hub = new TickHub();
		hub.clock.wall = Date.UTC(2026, 10, 1, 5, 59);
		hub.providerOffset = hub.clock.wall - START;
		hub.add({ notBefore });
		hub.loop.start();
		await hub.run(2 * MINUTE);
		hub.clock.advance(Date.UTC(2026, 10, 1, 13) - hub.clock.wall);
		await hub.run(59 * MINUTE);
		expect(hub.claims).toEqual([]);
		await hub.run(2 * MINUTE);
		await hub.loop.stop();
		expect(hub.claims).toHaveLength(1);
		expect(hub.claims[0]?.wall).toBeGreaterThanOrEqual(Date.UTC(2026, 10, 1, 14));
		expect(hub.claims[0]?.wall).toBeLessThan(Date.UTC(2026, 10, 1, 14, 0, 3));
	});
});

describe("an item that missed its window", () => {
	it("asks for approval again after a sleep past it, and nothing is sent", async () => {
		const hub = new TickHub();
		const missed = hub.add({ notBefore: START + MINUTE });
		const later = hub.add({ notBefore: START + 60 * MINUTE });
		hub.loop.start();
		await hub.run(30 * SECOND);
		hub.clock.advance(20 * MINUTE);
		hub.loop.resumed();
		await hub.run(SECOND);
		await hub.loop.stop();
		expect(missed).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		expect(later.state).toBe("SCHEDULED");
		expect([hub.reads, hub.claims, hub.sent]).toEqual([[], [], []]);
	});

	it("is one of many after a long sleep: they end a few per tick, and a due item goes first", async () => {
		const hub = new TickHub();
		hub.storeMs = 60;
		const missed = Array.from({ length: 12 }, () => hub.add({ notBefore: START - 60 * MINUTE }));
		const due = hub.add({ accountId: ACCOUNT_B });
		hub.loop.start();
		await hub.run(2 * SECOND);
		expect(due.state).toBe("SENDING");
		const left = missed.filter(({ state }) => state === "SCHEDULED").length;
		expect(left).toBeGreaterThan(5);
		await hub.run(13 * SECOND);
		await hub.loop.stop();
		expect(missed.map(({ reason }) => reason)).toEqual(Array(12).fill("missed"));
		const ticks = hub.calls.join().split("nextDue");
		for (const calls of ticks) expect(calls.split("miss ").length - 1).toBeLessThanOrEqual(2);
	});

	it("is ended too when its account is being disconnected", async () => {
		const hub = new TickHub();
		hub.silent.add(ACCOUNT_A);
		hub.pageSize = 2;
		const missed = Array.from({ length: 5 }, () => hub.add({ notBefore: START - 60 * MINUTE }));
		const next = hub.add({ notBefore: START - 10 * MINUTE });
		hub.loop.start();
		await hub.run(SECOND);
		expect(missed.map(({ reason }) => reason)).toEqual(Array(5).fill("missed"));
		expect(next.state).toBe("SCHEDULED");
		await hub.run(10 * MINUTE + 15 * SECOND);
		await hub.loop.stop();
		expect(next).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "missed" });
	});

	it("doesn't hold up another when it can't be ended", async () => {
		const hub = new TickHub();
		const stuck = hub.add({ notBefore: START - 60 * MINUTE });
		const missed = hub.add({ notBefore: START - 50 * MINUTE });
		hub.fault = (call) => {
			if (call === `miss ${stuck.id}`) throw new Error("damaged");
		};
		const tries = () => hub.calls.filter((call) => call === `miss ${stuck.id}`).length;
		expect(await hub.tick()).toBe(15_000);
		expect([stuck.state, missed.state, tries()]).toEqual(["SCHEDULED", "NEEDS_REAPPROVAL", 1]);
		hub.loop.start();
		await hub.run(4 * MINUTE);
		expect(tries()).toBe(1);
		await hub.run(2 * MINUTE);
		expect(tries()).toBe(2);
		hub.fault = () => {};
		hub.loop.resumed();
		await hub.run(SECOND);
		await hub.loop.stop();
		expect(stuck.reason).toBe("missed");
		expect(hub.errors).toEqual(["SCHEDULER_STORE"]);
	});
});

describe("the sweeps", () => {
	it("end old proposals page by page, a few per tick, and look again every five minutes", async () => {
		const hub = new TickHub();
		hub.pageSize = 2;
		hub.storeMs = 60;
		for (let n = 1; n <= 5; n++) hub.expired.add(ulidFor(500 + n));
		hub.loop.start();
		await hub.run(500);
		expect(hub.expired.size).toBeGreaterThan(2);
		await hub.run(6 * SECOND);
		expect(hub.expired.size).toBe(0);
		hub.expired.add(ulidFor(506));
		await hub.run(4 * MINUTE);
		expect(hub.expired.size).toBe(1);
		await hub.run(2 * MINUTE);
		await hub.loop.stop();
		expect(hub.expired.size).toBe(0);
	});

	it("start over at once after a resume, from the first page", async () => {
		const hub = new TickHub();
		hub.pageSize = 1;
		hub.storeMs = 60;
		for (const n of [502, 503, 504]) hub.expired.add(ulidFor(n));
		await hub.tick("start");
		hub.expired.add(ulidFor(501));
		await hub.tick("resumed");
		expect(hub.expired.has(ulidFor(501))).toBe(false);
		hub.storeMs = 0;
		await hub.tick();
		hub.expired.add(ulidFor(505));
		await hub.tick();
		expect(hub.expired.size).toBe(1);
		await hub.tick("divergence");
		expect(hub.expired.size).toBe(0);
	});

	it("start over when the gate closed in the middle", async () => {
		const hub = new TickHub();
		hub.expired.add(ulidFor(501)).add(ulidFor(502));
		hub.fault = (call) => {
			if (call === "pending") hub.gate.value = "paused";
		};
		expect(await hub.tick()).toBe(15_000);
		expect(hub.expired.size).toBe(2);
		hub.fault = () => {};
		hub.gate.value = "running";
		await hub.tick();
		expect(hub.expired.size).toBe(0);
	});

	it("take an item that they end out of those that are due", async () => {
		const hub = new TickHub();
		hub.expired.add(hub.add().id);
		await hub.tick();
		expect(hub.expired.size).toBe(0);
		expect([hub.checks, hub.reads, hub.claims]).toEqual([[], [], []]);
	});

	it("take their time with items that are far away", async () => {
		const hub = new TickHub();
		hub.storeMs = 60;
		for (let n = 0; n < 10; n++) hub.add({ notBefore: START + 60 * MINUTE });
		expect(await hub.tick()).toBe(15_000);
		expect(hub.calls.filter((call) => call.startsWith("miss "))).toHaveLength(1);
	});

	it("leave out the items that the tick has just read", async () => {
		const hub = new TickHub();
		const near = hub.add({ notBefore: START + 10 * MINUTE });
		const far = hub.add({ notBefore: START + 60 * MINUTE });
		hub.loop.start();
		await hub.run(4 * MINUTE);
		await hub.loop.stop();
		expect(hub.calls.filter((call) => call.startsWith("miss "))).toEqual([`miss ${far.id}`]);
		expect([near.state, far.state]).toEqual(["SCHEDULED", "SCHEDULED"]);
	});

	it("go on past an item that fails, let the sends go and report a failure once", async () => {
		const hub = new TickHub();
		const [first, second] = [ulidFor(501), ulidFor(502)];
		hub.expired.add(first).add(second);
		hub.fault = (call) => {
			if (call === `expire ${first}`) throw new Error("DYTEST-PRIVATE");
		};
		const item = hub.add();
		hub.loop.start();
		await hub.run(20 * MINUTE);
		expect([...hub.expired]).toEqual([first]);
		expect(item.state).toBe("SENDING");
		expect(hub.errors).toEqual(["SCHEDULER_STORE"]);
		hub.fault = () => {};
		await hub.run(70 * MINUTE);
		expect(hub.expired.size).toBe(0);
		hub.fault = (call) => {
			if (call === "missed") throw new Error("DYTEST-PRIVATE");
		};
		await hub.run(20 * MINUTE);
		await hub.loop.stop();
		expect(hub.errors).toEqual(["SCHEDULER_STORE", "SCHEDULER_STORE"]);
	});
});

describe("a problem of one item or account", () => {
	it("holds only that item when its read fails, tells it once and sends it when the read works", async () => {
		const hub = new TickHub();
		const failing = hub.add();
		const other = hub.add({ accountId: ACCOUNT_B });
		hub.read = async (target, signal) => {
			if (target.outboxId === failing.id && hub.clock.wall < START + 40 * SECOND)
				throw new Error("DYTEST-PRIVATE-PROVIDER-TEXT");
			return hub.observation(target, signal);
		};
		hub.loop.start();
		await hub.run(5 * SECOND);
		expect(other.state).toBe("SENDING");
		expect(kinds(hub)).toEqual([["read", "item", failing.id]]);
		expect(hub.body.holds()).toMatchObject([
			{ accountId: ACCOUNT_A, sinceWall: hub.told[0]?.sinceWall },
		]);
		await hub.run(30 * SECOND);
		expect(hub.reads.filter(({ outboxId }) => outboxId === failing.id)).toHaveLength(3);
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(failing.state).toBe("SENDING");
		expect(hub.body.holds()).toEqual([]);
		expect(hub.told).toHaveLength(1);
		expect(JSON.stringify([hub.told, hub.errors])).not.toContain("DYTEST");
	});

	it("delays one item only when a provider read hangs", async () => {
		const hub = new TickHub();
		const hanging = hub.add();
		const next = hub.add();
		const other = hub.add({ accountId: ACCOUNT_B, notBefore: START + 7 * SECOND });
		hub.read = (target, signal) =>
			target.outboxId === hanging.id ? new Promise(() => {}) : hub.observation(target, signal);
		hub.loop.start();
		await hub.run(3 * SECOND);
		expect(next.state).toBe("SENDING");
		expect(hub.body.holds()).toEqual([]);
		await hub.run(5 * SECOND);
		expect(other.state).toBe("SENDING");
		expect(hub.sent).toEqual([next.id, other.id]);
		await hub.run(3 * SECOND);
		await hub.loop.stop();
		expect(kinds(hub)).toEqual([["read", "item", hanging.id]]);
	});

	it("isn't a cut read: the tick's end says nothing about the provider", async () => {
		const hub = new TickHub();
		const items = [0, 5_000, 11_500, 14_500].map((ms, n) =>
			hub.add({ accountId: ulidFor(31 + n), notBefore: START + ms }),
		);
		hub.check = async () => ({ ok: true });
		hub.read = () => new Promise(() => {});
		expect(await hub.tick()).toBe(0);
		const ids = items.map(({ id }) => id);
		expect(hub.reads.map(({ outboxId }) => outboxId)).toEqual(ids.slice(0, 3));
		expect(hub.body.holds().map(({ outboxId }) => outboxId)).toEqual(ids.slice(0, 2));
	});

	it("holds an item while it can't be read again", async () => {
		const hub = new TickHub();
		const item = hub.add();
		const other = hub.add({ accountId: ACCOUNT_B });
		hub.fault = (call) => {
			if (call === `item ${item.id}`) throw new Error("DYTEST-PRIVATE");
		};
		expect(await hub.tick()).toBeGreaterThan(14_000);
		expect(kinds(hub)).toEqual([["data", "item", item.id]]);
		expect(hub.sent).toEqual([other.id]);
		hub.fault = () => {};
		hub.clock.advance(15 * SECOND);
		await hub.tick();
		expect(item.state).toBe("SENDING");
		expect(hub.body.holds()).toEqual([]);
	});

	it("is shown only while it lasts, even when another takes its place", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.read = async (target, signal) => {
			if (hub.reads.length === 1) throw new Error("offline");
			return hub.observation(target, signal);
		};
		await hub.tick();
		expect(kinds(hub)).toEqual([["read", "item", item.id]]);
		hub.clock.advance(15 * SECOND);
		hub.providerOffset = 5 * MINUTE;
		await hub.tick();
		expect(kinds(hub)).toEqual([["skew", "account", null]]);
		hub.clock.advance(15 * SECOND);
		hub.providerOffset = -MINUTE;
		await hub.tick();
		expect([hub.reads.length, hub.claims, hub.body.holds()]).toEqual([3, [], []]);
	});

	it("is over once a read says that the item is only too early", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.providerOffset = -MINUTE;
		hub.read = async (target, signal) => {
			if (hub.reads.length === 1) throw new Error("offline");
			return hub.observation(target, signal);
		};
		await hub.tick();
		expect(kinds(hub)).toEqual([["read", "item", item.id]]);
		hub.clock.advance(15 * SECOND);
		await hub.tick();
		expect([hub.reads.length, hub.claims, hub.body.holds()]).toEqual([2, [], []]);
	});

	it("holds the account while one of its rows can't be read", async () => {
		const hub = new TickHub();
		const damaged = hub.add();
		const other = hub.add({ accountId: ACCOUNT_B });
		hub.fault = (call) => {
			if (call === "nextDue" || call === `page ${ACCOUNT_A}`) throw new Error("damaged row");
		};
		await hub.tick();
		await hub.tick();
		expect(other.state).toBe("SENDING");
		expect(kinds(hub)).toEqual([["data", "account", null]]);
		expect(hub.told).toHaveLength(1);
		expect(hub.errors).toEqual(["SCHEDULER_STORE"]);
		hub.fault = () => {};
		await hub.tick();
		expect(damaged.state).toBe("SENDING");
		expect(hub.body.holds()).toEqual([]);
	});

	it("refuses pages that would never end", async () => {
		const endless: ((items: DueItems) => DueItems["page"])[] = [
			() => () => ({ items: [], nextCursor: { notBefore: START, outboxId: ulidFor(9) } }),
			(items) => (accountId, until) => ({
				...items.page(accountId, until, null),
				nextCursor: { notBefore: START, outboxId: ulidFor(1) },
			}),
		];
		for (const page of endless) {
			const hub = new TickHub((options) => ({
				...options,
				items: { ...options.items, page: page(options.items) },
			}));
			hub.add();
			await hub.tick();
			expect(kinds(hub)).toEqual([["data", "account", null]]);
			expect(hub.claims).toEqual([]);
		}
	});

	it("reads hook answers as plain data and never trusts another read's clock", async () => {
		let ran = 0;
		const answers: ((good: PreclaimObservation) => unknown)[] = [
			(good) => ({
				...good,
				get newestInbound() {
					ran++;
					return null;
				},
			}),
			(good) =>
				new Proxy(
					{ ...good },
					{
						ownKeys() {
							ran++;
							return [];
						},
					},
				),
			(good) => ({ ...good, extra: true }),
			(good) => ({ ...good, complete: 1 }),
			(good) => ({ ...good, facts: "same" }),
			(good) => ({ ...good, newestInbound: "yesterday" }),
			(good) => ({ ...good, complete: false }),
			() => null,
		];
		for (const [index, answer] of answers.entries()) {
			const hub = new TickHub();
			const item = hub.add();
			hub.read = async (target, signal) =>
				answer(await hub.observation(target, signal)) as PreclaimObservation;
			await hub.tick();
			expect(kinds(hub), String(index)).toEqual([["read", "item", item.id]]);
			expect(hub.claims, String(index)).toEqual([]);
		}
		expect(ran).toBe(0);

		const hub = new TickHub();
		const item = hub.add();
		hub.read = async (target, signal) => {
			const good = await hub.observation(target, signal);
			const { requestWall, requestMono, responseWall, responseMono } = good.date;
			const times = { requestWall, requestMono, responseWall, responseMono };
			return hub.reads.length === 1
				? { ...good, date: observe(START, times, ulidFor(77)) }
				: { ...good, date: { ...good.date } };
		};
		hub.loop.start();
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(hub.reads).toHaveLength(2);
		expect(kinds(hub)).toEqual([["clock", "account", null]]);
		expect(item.state).toBe("SCHEDULED");
	});

	it("doesn't stop the sends when a listener fails", async () => {
		let holds = 0;
		const hub = new TickHub((options) => ({
			...options,
			onHold: async () => {
				holds++;
				throw new Error("listener");
			},
			wake: () => {
				throw new Error("listener");
			},
		}));
		hub.modes.set(ACCOUNT_A, "unavailable");
		hub.add();
		const other = hub.add({ accountId: ACCOUNT_B });
		hub.send = () => hub.clock.after(8 * SECOND);
		await hub.tick();
		await hub.run(5 * SECOND);
		expect([holds, other.state]).toEqual([1, "SENDING"]);

		let calls = 0;
		const again = new TickHub((options) => ({
			...options,
			onHold: () => {
				if (++calls === 1) throw new Error("listener");
			},
		}));
		again.modes.set(ACCOUNT_A, "unavailable");
		again.add();
		again.loop.start();
		await again.run(50 * SECOND);
		await again.loop.stop();
		expect([calls, again.errors]).toEqual([2, ["SCHEDULER_STORE"]]);
	});
});

describe("the account check", () => {
	it("runs once 15 minutes ahead for all items that come up, and not again when they are due", async () => {
		const hub = new TickHub();
		// Both come up between the ticks at 4:45 and 5:00.
		const notBefore = START + 20 * MINUTE - 10 * SECOND;
		const items = [hub.add({ notBefore }), hub.add({ notBefore: notBefore + 5 * SECOND })];
		hub.loop.start();
		await hub.run(5 * MINUTE - 11 * SECOND);
		expect(hub.checks).toEqual([]);
		await hub.run(12 * SECOND);
		expect(hub.checks).toMatchObject([
			{ outboxIds: items.map(({ id }) => id), earliestNotBefore: notBefore },
		]);
		expect(hub.reads).toEqual([]);
		await hub.run(LEAD);
		await hub.loop.stop();
		expect(hub.checks).toHaveLength(1);
		expect(items.map(({ state }) => state)).toEqual(["SENDING", "SENDING"]);
	});

	it("keeps scheduled items back until one passes, but not an immediate one", async () => {
		const hub = new TickHub();
		const scheduled = hub.add();
		const immediate = hub.add({ state: "APPROVED" });
		hub.check = async () => ({ ok: false, failure: "quota" });
		hub.loop.start();
		await hub.run(5 * SECOND);
		hub.loop.wake();
		await hub.run(5 * SECOND);
		expect(hub.checks).toHaveLength(1);
		await hub.run(10 * SECOND);
		expect(immediate.state).toBe("SENDING");
		expect(scheduled.state).toBe("SCHEDULED");
		expect([hub.checks.length, hub.reads.length]).toEqual([2, 0]);
		expect(kinds(hub)).toEqual([["preflight", "account", null]]);
		hub.check = async () => ({ ok: true });
		await hub.run(15 * SECOND);
		await hub.loop.stop();
		expect(scheduled.state).toBe("SENDING");
		expect(hub.body.holds()).toEqual([]);
		expect(hub.told).toHaveLength(1);
	});

	it("reports a wrong clock ahead of time and refuses a clock that isn't its own", async () => {
		const skewed = new TickHub();
		skewed.providerOffset = 3 * MINUTE;
		skewed.add({ notBefore: START + 10 * MINUTE });
		await skewed.tick();
		expect(kinds(skewed)).toEqual([["skew", "account", null]]);

		const answers: ((
			hub: TickHub,
			...args: Parameters<TickHub["check"]>
		) => Promise<PreflightResult>)[] = [
			async () => ({ ok: false, failure: "clock" }),
			async (hub, target, signal) => ({
				ok: true,
				date: { ...(await hub.date(target, signal)) },
			}),
			async (hub, { accountId }, signal) => ({
				ok: true,
				date: await hub.date({ readId: ulidFor(77), accountId }, signal),
			}),
		];
		for (const answer of answers) {
			const hub = new TickHub();
			hub.add({ notBefore: START + 10 * MINUTE });
			hub.check = (target, signal) => answer(hub, target, signal);
			await hub.tick();
			expect(kinds(hub)).toEqual([["clock", "account", null]]);
		}
	});

	it("takes back an earlier pass when it fails for a later item", async () => {
		const hub = new TickHub();
		const item = hub.add({ notBefore: START + 2 * MINUTE });
		hub.loop.start();
		await hub.run(MINUTE);
		expect(hub.checks).toHaveLength(1);
		hub.check = async () => ({ ok: false, failure: "auth" });
		hub.add({ notBefore: START + 5 * MINUTE });
		hub.loop.wake();
		await hub.run(3 * MINUTE);
		expect([hub.reads, item.state]).toEqual([[], "SCHEDULED"]);
		hub.check = async () => ({ ok: true });
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(item.state).toBe("SENDING");
	});

	it("runs again for an account that could not send for a while", async () => {
		const hub = new TickHub();
		hub.add({ notBefore: START + 10 * MINUTE });
		await hub.tick();
		await hub.tick();
		expect(hub.checks).toHaveLength(1);
		hub.modes.set(ACCOUNT_A, "unavailable");
		await hub.tick();
		hub.modes.delete(ACCOUNT_A);
		await hub.tick();
		expect(hub.checks).toHaveLength(2);
	});

	it("comes first for an account that becomes available during a tick", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.modes.set(ACCOUNT_A, "unavailable");
		hub.fault = (call) => {
			if (call === "pending") hub.modes.delete(ACCOUNT_A);
		};
		const wait = await hub.tick();
		expect([hub.modes.size, hub.checks, hub.reads]).toEqual([0, [], []]);
		hub.clock.advance(wait);
		await hub.tick();
		expect([hub.checks.length, hub.reads.length, item.state]).toEqual([1, 1, "SENDING"]);
	});

	it("comes first for an item whose next try falls into a long tick", async () => {
		const hub = new TickHub();
		const item = hub.add();
		const hanging = hub.add({ accountId: ACCOUNT_B, notBefore: START + 10 * SECOND });
		hub.check = async () =>
			hub.checks.length === 1 ? { ok: false, failure: "probe" } : { ok: true };
		hub.read = (target, signal) =>
			target.outboxId === hanging.id ? new Promise(() => {}) : hub.observation(target, signal);
		hub.loop.start();
		await hub.run(19 * SECOND);
		expect([hub.checks.length, hub.reads.length, item.state]).toEqual([2, 1, "SCHEDULED"]);
		await hub.run(5 * SECOND);
		await hub.loop.stop();
		expect(hub.checks.at(-1)).toMatchObject({ accountId: ACCOUNT_A });
		expect([hub.checks.length, item.state]).toEqual([3, "SENDING"]);
	});

	it("is a failure when it throws or hangs, and other accounts go on beside it", async () => {
		const hub = new TickHub();
		const third = ulidFor(33);
		const throwing = hub.add();
		const hanging = hub.add({ accountId: ACCOUNT_B });
		const fine = hub.add({ accountId: third });
		const later = hub.add({ accountId: third, notBefore: START + 12 * SECOND });
		hub.check = async (target, signal) => {
			if (target.accountId === ACCOUNT_A) throw new Error("offline");
			if (target.accountId === ACCOUNT_B) return new Promise(() => {});
			return { ok: true, date: await hub.date(target, signal) };
		};
		const before = hub.clock.mono;
		await hub.tick();
		expect(hub.clock.mono - before).toBeLessThanOrEqual(15_000);
		expect([fine.state, later.state]).toEqual(["SENDING", "SENDING"]);
		expect((hub.claims[1]?.mono ?? 0) - before).toBeLessThan(13 * SECOND);
		expect([throwing.state, hanging.state]).toEqual(["SCHEDULED", "SCHEDULED"]);
		expect(kinds(hub)).toEqual([
			["preflight", "account", null],
			["preflight", "account", null],
		]);
	});

	it("lets its items wait and doesn't try them meanwhile", async () => {
		const hub = new TickHub();
		for (let n = 0; n < 5; n++) hub.add();
		hub.check = () => new Promise(() => {});
		await hub.tick();
		// Every try asks the gate first.
		expect(hub.gate.reads).toBeLessThan(20);
		expect(hub.reads).toEqual([]);
	});

	it("is held apart from a wrong clock of the same account", async () => {
		const hub = new TickHub();
		const again = hub.add({ state: "RETRY_WAIT" });
		hub.add({ notBefore: START + 10 * MINUTE });
		hub.check = async () => ({ ok: false, failure: "auth" });
		hub.providerOffset = 5 * MINUTE;
		hub.loop.start();
		await hub.run(5 * SECOND);
		expect(kinds(hub)).toEqual([
			["preflight", "account", null],
			["skew", "account", null],
		]);
		hub.providerOffset = 0;
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		expect(again.state).toBe("SENDING");
		expect(kinds(hub)).toEqual([["preflight", "account", null]]);
		expect(hub.told).toHaveLength(2);
	});
});

describe("sends", () => {
	it("keep the pace when two items are due together", async () => {
		const hub = new TickHub();
		for (let n = 0; n < 3; n++) hub.add({ holdIfNewInbound: false });
		for (let n = 0; n < 2; n++) hub.add({ accountId: ACCOUNT_B, channel: "C1" });
		hub.loop.start();
		await hub.run(SECOND);
		expect(hub.reads).toHaveLength(2);
		await hub.run(9 * SECOND);
		await hub.loop.stop();
		const times = (accountId: string) =>
			hub.claims.filter(({ request }) => request.accountId === accountId).map(({ mono }) => mono);
		const [first = 0, second = 0, third = 0] = times(ACCOUNT_A);
		expect(second - first).toBeGreaterThanOrEqual(2_000);
		expect(third - second).toBeGreaterThanOrEqual(2_000);
		expect(third - first).toBeLessThan(5_000);
		const [one = 0, two = 0] = times(ACCOUNT_B);
		expect(two - one).toBeGreaterThanOrEqual(1_000);
		expect(two - one).toBeLessThan(1_500);
	});

	it("go one at a time in an account and reach an end, whatever comes back", {
		timeout: 60_000,
	}, async () => {
		let sent = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						account: fc.nat(2),
						channel: fc.constantFrom("C1", "C2"),
						state: fc.constantFrom("SCHEDULED", "SCHEDULED", "APPROVED", "RETRY_WAIT"),
						startsIn: fc.integer({ min: -MINUTE, max: 2 * MINUTE }),
						length: fc.integer({ min: 5 * SECOND, max: 4 * MINUTE }),
					}),
					{ minLength: 1, maxLength: 10 },
				),
				fc.array(fc.nat(99), { minLength: 50, maxLength: 50 }),
				async (plans, dice) => {
					const hub = new TickHub();
					let rolls = 0;
					const roll = () => dice[rolls++ % dice.length] ?? 0;
					for (const { account, channel, state, startsIn, length } of plans)
						hub.add({
							accountId: ulidFor(700 + account),
							channel: account === 0 ? null : channel,
							state,
							notBefore: START + startsIn,
							deliverBy: START + startsIn + length,
						});
					const answer = async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
						const fate = roll();
						if (fate < 15) throw new Error("offline");
						if (fate < 20) return new Promise(() => {});
						await hub.clock.after(roll() * 110, signal);
						return work();
					};
					hub.check = (target, signal) =>
						answer(signal, async () => ({ ok: true, date: await hub.date(target, signal) }));
					hub.read = (target, signal) => answer(signal, () => hub.observation(target, signal));
					const running = new Set<string>();
					const rested = new Map<string, number>();
					// Collected, because the tick contains whatever its executor throws.
					const broken: string[] = [];
					const keyOf = (id: string) => {
						const item = hub.items.get(id);
						return `${item?.accountId}/${item?.channel}`;
					};
					hub.claim = async (request) => {
						const { accountId, outboxId, window } = request;
						const { wall, mono } = hub.clock;
						if (running.has(accountId)) broken.push("two at a time");
						if (mono < (rested.get(keyOf(outboxId)) ?? 0)) broken.push("too fast");
						if (wall < window.notBefore) broken.push("early");
						if (wall > window.deliverBy) broken.push("late");
						running.add(accountId);
						await hub.clock.after(roll() * 80);
						const fate = roll();
						const refusal: Refusal | undefined =
							fate < 10
								? { kind: "busy", retryInMs: roll() * 100 }
								: fate < 15
									? { kind: "refused", reason: "fenced" }
									: hub.claimNow(request);
						if (refusal !== undefined) running.delete(accountId);
						return refusal;
					};
					hub.send = async (id) => {
						await hub.clock.after(roll() * 150);
						running.delete(hub.items.get(id)?.accountId ?? "");
						rested.set(keyOf(id), hub.clock.mono + (hub.items.get(id)?.channel ? 1_000 : 2_000));
					};
					hub.loop.start();
					await hub.run(8 * MINUTE);
					await hub.loop.stop();
					for (const { state } of hub.items.values())
						expect(["SENDING", "NEEDS_REAPPROVAL"]).toContain(state);
					expect(new Set(hub.sent).size).toBe(hub.sent.length);
					expect([broken, hub.errors, hub.unguarded, hub.body.holds()]).toEqual([[], [], [], []]);
					sent += hub.sent.length;
				},
			),
			{ numRuns: 100 },
		);
		expect(sent).toBeGreaterThan(100);
	});

	it("keep the pace when an item's read is slower than the next one's", async () => {
		const hub = new TickHub();
		const slow = hub.add();
		const next = hub.add();
		hub.read = async (target, signal) => {
			if (target.outboxId === slow.id) await hub.clock.after(2_500, signal);
			return hub.observation(target, signal);
		};
		hub.loop.start();
		await hub.run(10 * SECOND);
		await hub.loop.stop();
		expect(hub.sent).toEqual([next.id, slow.id]);
		const [first = 0, second = 0] = hub.claims.map(({ mono }) => mono);
		expect(second - first).toBeGreaterThanOrEqual(2_000);
	});

	it("go on as soon as a long send ends, though a read of another account hangs", async () => {
		const hub = new TickHub();
		hub.add({ accountId: ACCOUNT_B });
		const items = [hub.add({ channel: "C1" }), hub.add({ channel: "C2" })];
		hub.read = (target, signal) =>
			target.accountId === ACCOUNT_B ? new Promise(() => {}) : hub.observation(target, signal);
		hub.send = () => hub.clock.after(7 * SECOND);
		hub.loop.start();
		await hub.run(7 * SECOND);
		expect(items.map(({ state }) => state)).toEqual(["SENDING", "SCHEDULED"]);
		await hub.run(2 * SECOND);
		await hub.loop.stop();
		expect(items.map(({ state }) => state)).toEqual(["SENDING", "SENDING"]);
	});

	it("wait for the account's running send, then go on at once", async () => {
		const hub = new TickHub();
		const over = Promise.withResolvers<void>();
		hub.send = () => over.promise;
		const [first, second] = [
			hub.add({ channel: "C1" }),
			hub.add({ channel: "C2", notBefore: START + SECOND }),
		];
		hub.loop.start();
		await hub.run(30 * SECOND);
		expect([first.state, second.state]).toEqual(["SENDING", "SCHEDULED"]);
		expect(hub.body.nextDue()).toEqual({
			notBefore: first.notBefore,
			deliverBy: second.deliverBy,
		});
		hub.send = async () => {};
		over.resolve();
		await hub.run(SECOND);
		await hub.loop.stop();
		expect(second.state).toBe("SENDING");
		expect(hub.wakes).toBeGreaterThan(0);
	});

	it("follow what the executor answers", async () => {
		const answer = async (refusal: Refusal | Error, gone = false) => {
			const hub = new TickHub();
			const item = hub.add();
			hub.claim = async () => {
				if (gone) item.version++;
				if (refusal instanceof Error) throw refusal;
				return refusal;
			};
			const wait = await hub.tick();
			expect(hub.sent).toEqual([]);
			expect(hub.claims).toHaveLength(1);
			return [wait, hub.body.holds().map(({ kind }) => kind)];
		};
		expect(await answer({ kind: "busy", retryInMs: 4_000 })).toEqual([4_000, []]);
		expect(await answer({ kind: "busy", retryInMs: 0 })).toEqual([1_000, []]);
		expect(await answer({ kind: "busy", retryInMs: Number.NaN })).toEqual([1_000, []]);
		expect(await answer({ kind: "busy", retryInMs: 14_999 })).toEqual([14_999, []]);
		expect(await answer({ kind: "busy", retryInMs: 15_000 })).toEqual([15_000, ["account"]]);
		expect(await answer({ kind: "busy", retryInMs: 1e9 })).toEqual([15_000, ["account"]]);
		expect(await answer({ kind: "refused", reason: "state" }, true)).toEqual([15_000, []]);
		expect(await answer({ kind: "refused", reason: "fenced" })).toEqual([15_000, ["data"]]);
		expect(await answer({ kind: "refused", reason: "window" })).toEqual([15_000, ["clock"]]);
		expect(await answer(new Error("DYTEST-PRIVATE"))).toEqual([15_000, ["data"]]);
	});

	it("are tried again within 15 seconds, however long the executor would wait", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.claim = async (request) =>
			hub.claims.length === 1 ? { kind: "busy", retryInMs: 1e9 } : hub.claimNow(request);
		hub.clock.advance(await hub.tick());
		expect(kinds(hub)).toEqual([["account", "account", null]]);
		await hub.tick();
		expect(item.state).toBe("SENDING");
		expect([hub.told.length, hub.body.holds()]).toEqual([1, []]);
	});

	it("wait together while their account can't send, and are tried again after 15 seconds", async () => {
		const hub = new TickHub();
		const items = [hub.add(), hub.add({ state: "APPROVED" }), hub.add({ channel: "C1" })];
		hub.claim = async (request) =>
			hub.claims.length < 3 ? { kind: "busy", retryInMs: 15 * SECOND } : hub.claimNow(request);
		hub.loop.start();
		for (const tried of [1, 2]) {
			await hub.run(14 * SECOND);
			expect(hub.claims).toHaveLength(tried);
			expect(kinds(hub)).toEqual([["account", "account", null]]);
		}
		await hub.run(3 * SECOND);
		expect([hub.sent.length, hub.body.holds()]).toEqual([2, []]);
		await hub.run(5 * SECOND);
		await hub.loop.stop();
		expect(items.map(({ state }) => state)).toEqual(["SENDING", "SENDING", "SENDING"]);
		expect([hub.claims.length, hub.told.length]).toEqual([5, 1]);
	});

	it("show their account's hold no longer once its answer is about the item alone", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.claim = async () =>
			hub.claims.length === 1
				? { kind: "busy", retryInMs: 15 * SECOND }
				: { kind: "refused", reason: "fenced" };
		hub.clock.advance(await hub.tick());
		await hub.tick();
		expect(kinds(hub)).toEqual([["data", "item", item.id]]);
	});

	it("leave their places to other accounts while a token can't be refreshed", async () => {
		const hub = new TickHub();
		const stuck = new Set(Array.from({ length: 8 }, (_, n) => ulidFor(700 + n)));
		for (const accountId of stuck) for (let n = 0; n < 4; n++) hub.add({ accountId });
		const healthy = hub.add({
			accountId: ulidFor(800),
			channel: "C1",
			deliverBy: START + 2 * MINUTE,
		});
		// The executor has eight places, and a refresh that hangs takes one for ten seconds.
		let running = 0;
		hub.claim = async (request) => {
			if (running === 8) return { kind: "busy", retryInMs: SECOND };
			if (!stuck.has(request.accountId)) return hub.claimNow(request);
			running++;
			await hub.clock.after(10 * SECOND);
			running--;
			return { kind: "busy", retryInMs: 15 * SECOND };
		};
		hub.loop.start();
		await hub.run(3 * MINUTE);
		await hub.loop.stop();
		expect(healthy.state).toBe("SENDING");
		expect(hub.body.holds()).toHaveLength(stuck.size);
	});

	it("end the item when its claim finds a new reply or the window over", async () => {
		const replied = new TickHub();
		const asks = replied.add();
		replied.claim = async () => ({ kind: "refused", reason: "voided" });
		await replied.tick();
		expect(asks).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "new_reply" });

		const late = new TickHub();
		const missed = late.add({ notBefore: START - MINUTE, deliverBy: START + 3 * SECOND });
		late.claim = async () => {
			late.clock.advance(3 * SECOND);
			return { kind: "refused", reason: "window" };
		};
		await late.tick();
		expect(late.claims).toHaveLength(1);
		expect(missed).toMatchObject({ state: "NEEDS_REAPPROVAL", reason: "missed" });
		for (const hub of [replied, late])
			expect([hub.sent, hub.told, hub.body.holds(), hub.unguarded]).toEqual([[], [], [], []]);
	});

	it("go on after their tick, and none is started twice", async () => {
		const hub = new TickHub();
		const slow = hub.add();
		const next = hub.add();
		const other = hub.add({ accountId: ACCOUNT_B, notBefore: START + 7 * SECOND });
		hub.claim = async (request) => {
			if (request.outboxId === slow.id) await hub.clock.after(8 * SECOND);
			return hub.claimNow(request);
		};
		hub.loop.start();
		await hub.run(8 * SECOND);
		expect([slow.state, next.state, other.state]).toEqual(["SCHEDULED", "SCHEDULED", "SENDING"]);
		expect(hub.body.holds()).toEqual([]);
		await hub.run(5 * SECOND);
		await hub.loop.stop();
		expect(hub.sent).toEqual([other.id, slow.id, next.id]);
		expect(hub.claims).toHaveLength(3);
	});

	it("are dealt with when they come back after their tick, at the item's next turn", async () => {
		const late = async (refusal: Refusal | Error, during?: (hub: TickHub) => void) => {
			const hub = new TickHub(({ channels, ...options }) => {
				const { preclaim } = channels.email ?? {};
				return { ...options, channels: preclaim ? { email: { preclaim } } : {} };
			});
			const item = hub.add();
			hub.claim = async (request) => {
				if (hub.claims.length > 1) return hub.claimNow(request);
				await hub.clock.after(8 * SECOND);
				if (refusal instanceof Error) throw refusal;
				return refusal;
			};
			hub.loop.start();
			await hub.run(22 * SECOND);
			during?.(hub);
			expect([hub.claims.length, hub.told, hub.body.holds()]).toEqual([1, [], []]);
			await hub.run(2 * SECOND);
			await hub.loop.stop();
			expect([hub.errors, hub.unguarded, hub.body.holds()]).toEqual([[], [], []]);
			return [hub.told.map(({ kind }) => kind), hub.reads.length, item.state, item.reason];
		};
		const sent = [2, "SENDING", null];
		expect(await late({ kind: "busy", retryInMs: 15_000 })).toEqual([["account"], ...sent]);
		expect(await late({ kind: "refused", reason: "state" })).toEqual([["data"], ...sent]);
		expect(await late({ kind: "refused", reason: "window" })).toEqual([["clock"], ...sent]);
		expect(await late(new Error("DYTEST-PRIVATE"))).toEqual([["data"], ...sent]);
		const over = [[], 1, "NEEDS_REAPPROVAL", "new_reply"];
		expect(await late({ kind: "refused", reason: "voided" })).toEqual(over);
		// The answer was about the item as it was before.
		const change = (hub: TickHub) => {
			for (const item of hub.items.values()) item.version++;
		};
		expect(await late({ kind: "refused", reason: "voided" }, change)).toEqual([[], ...sent]);
	});

	it("are tried again later when a refusal comes after their tick", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.claim = async (request) => {
			if (hub.claims.length > 1) return hub.claimNow(request);
			await hub.clock.after(8 * SECOND);
			return { kind: "refused", reason: "window" };
		};
		hub.loop.start();
		await hub.run(23 * SECOND);
		expect([hub.reads.length, item.state]).toEqual([1, "SCHEDULED"]);
		await hub.run(2 * SECOND);
		await hub.loop.stop();
		expect([hub.reads.length, item.state]).toEqual([2, "SENDING"]);
	});

	it("start afresh for an item that was gone for a while", async () => {
		const hub = new TickHub();
		const item = hub.add();
		hub.claim = async (request) => {
			if (hub.claims.length > 1) return hub.claimNow(request);
			await hub.clock.after(8 * SECOND);
			return { kind: "refused", reason: "voided" };
		};
		await hub.tick();
		hub.clock.advance(3 * SECOND);
		await settle(1);
		expect(hub.wakes).toBe(1);
		hub.silent.add(ACCOUNT_A);
		await hub.tick();
		hub.silent.clear();
		// Neither the old answer nor the wait that it brought counts any more.
		await hub.tick();
		expect([hub.claims.length, item.state, hub.told]).toEqual([2, "SENDING", []]);
	});
});

describe("the gate and the stop", () => {
	it("read and send nothing while the gate is paused", async () => {
		const hub = new TickHub();
		hub.add();
		hub.expired.add(ulidFor(501));
		hub.gate.value = "paused";
		expect(await hub.tick()).toBe(15_000);
		expect([hub.calls, hub.reads, hub.checks]).toEqual([[], [], []]);

		const broken = new TickHub();
		broken.add();
		broken.gate.state = () => {
			throw new Error("DYTEST-PRIVATE");
		};
		expect(await broken.tick()).toBe(15_000);
		expect([broken.calls, broken.reads, broken.checks]).toEqual([[], [], []]);
	});

	it("let the reads of a tick end before the tick does", async () => {
		const hub = new TickHub();
		hub.add();
		hub.add({ accountId: ACCOUNT_B });
		let ended = 0;
		hub.read = async (target, signal) => {
			await hub.clock.after(target.accountId === ACCOUNT_A ? 3 * SECOND : SECOND, signal);
			hub.gate.value = "paused";
			ended++;
			return hub.observation(target, signal);
		};
		expect(await hub.tick()).toBe(15_000);
		expect([ended, hub.claims]).toEqual([2, []]);
	});

	it("ask the gate before every store call and account check, wherever it closes", {
		timeout: 60_000,
	}, async () => {
		const scenario = (closesAfter: number) => {
			const hub = new TickHub();
			hub.gate.closesAfter = closesAfter;
			hub.expired.add(ulidFor(501));
			hub.add({ notBefore: START - 60 * MINUTE });
			hub.add();
			hub.add({ state: "APPROVED" });
			const failing = hub.add({ accountId: ACCOUNT_B });
			hub.add({ accountId: ACCOUNT_B, notBefore: START + 5 * SECOND });
			hub.read = async (target, signal) => {
				if (target.outboxId === failing.id) throw new Error("offline");
				return hub.observation(target, signal);
			};
			return hub;
		};
		const whole = scenario(Number.POSITIVE_INFINITY);
		await whole.tick();
		expect(whole.unguarded).toEqual([]);
		expect(whole.claims).toHaveLength(1);
		for (let answers = 0; answers <= whole.gate.reads; answers++) {
			const hub = scenario(answers);
			const wait = await hub.tick();
			expect(hub.unguarded, String(answers)).toEqual([]);
			// Each store call takes an answer of its own, and so does the start of the checks.
			const needed = hub.calls.length + Math.min(hub.checks.length, 1);
			expect(needed, String(answers)).toBeLessThanOrEqual(answers);
			if (hub.gate.reads > answers) expect(wait).toBe(15_000);
		}
	});

	it("send nothing after a stop during the check or the read", async () => {
		for (const phase of ["check", "read"] as const) {
			const hub = new TickHub();
			const item = hub.add();
			let running: AbortSignal | undefined;
			hub[phase] = (_target: unknown, signal: AbortSignal): Promise<never> => {
				running = signal;
				return new Promise(() => {});
			};
			hub.loop.start();
			await hub.run(SECOND);
			expect(running?.aborted, phase).toBe(false);
			const before = hub.clock.mono;
			await hub.loop.stop();
			expect(running?.aborted, phase).toBe(true);
			expect(hub.clock.mono).toBe(before);
			expect([hub.claims, hub.body.holds(), item.state]).toEqual([[], [], "SCHEDULED"]);
		}
	});

	it("tell a running send of a stop and leave its end to the executor", async () => {
		const hub = new TickHub();
		const item = hub.add();
		const over = Promise.withResolvers<void>();
		let running: AbortSignal | undefined;
		hub.claim = async (request, signal) => {
			running = signal;
			return hub.claimNow(request);
		};
		hub.send = () => over.promise;
		hub.loop.start();
		await hub.run(SECOND);
		expect([hub.sent, running?.aborted]).toEqual([[item.id], false]);
		await hub.loop.stop();
		expect(running?.aborted).toBe(true);
		over.resolve();
		await settle();
		expect([hub.claims.length, hub.body.holds()]).toEqual([1, []]);
	});

	it("refuse a second tick beside a running one", async () => {
		const hub = new TickHub();
		hub.add();
		const running = hub.tick();
		await expect(hub.tick()).rejects.toMatchObject({ code: "SCHEDULER_STATE" });
		await running;
		expect(hub.claims).toHaveLength(1);
	});

	it("end the tick when the clock can't wait any more", async () => {
		const hub = new TickHub((options) => ({
			...options,
			clock: {
				wallMs: () => options.clock.wallMs(),
				monotonicMs: () => options.clock.monotonicMs(),
				after: () => Promise.reject(new Error("no timers")),
			},
		}));
		const item = hub.add();
		hub.check = async () => ({ ok: true });
		await hub.tick();
		expect(hub.claims).toEqual([]);
		expect(item.state).toBe("SCHEDULED");
	});
});

describe("what the tick reports", () => {
	it("returns the time until the next event", async () => {
		const idle = new TickHub();
		expect(await idle.tick()).toBe(15_000);
		idle.add({ notBefore: START + 60 * MINUTE });
		expect(await idle.tick()).toBe(15_000);
		expect(idle.calls).not.toContain("accounts");

		const soon = new TickHub();
		const item = soon.add({ notBefore: START + 3_500 });
		expect(await soon.tick()).toBe(item.notBefore - soon.clock.wall);
		expect(soon.reads).toEqual([]);

		const paced = new TickHub();
		paced.add();
		paced.add();
		const wait = await paced.tick();
		expect(paced.clock.mono + wait).toBe((paced.claims[0]?.mono ?? 0) + 2_000);
	});

	it("names the next start, and the last end once an item is near", async () => {
		const hub = new TickHub();
		expect(hub.body.nextDue()).toBeNull();
		const far = hub.add({ notBefore: START + 3 * 60 * MINUTE });
		hub.add({ accountId: ACCOUNT_B, notBefore: START + 4 * 60 * MINUTE });
		await hub.tick();
		expect(hub.body.nextDue()).toEqual({ notBefore: far.notBefore, deliverBy: null });
		const first = hub.add({ notBefore: START + 5 * MINUTE });
		const last = hub.add({ accountId: ACCOUNT_B, notBefore: START + 14 * MINUTE });
		await hub.tick();
		expect(hub.body.nextDue()).toEqual({
			notBefore: first.notBefore,
			deliverBy: last.deliverBy,
		});
	});

	it("passes over a near item whose account can't send now", async () => {
		const hub = new TickHub();
		const held = hub.add({ accountId: ACCOUNT_B, notBefore: START + 5 * MINUTE });
		hub.modes.set(ACCOUNT_B, "unavailable");
		await hub.tick();
		expect(hub.body.nextDue()).toBeNull();
		const near = hub.add({ notBefore: START + 10 * MINUTE });
		await hub.tick();
		expect(hub.body.nextDue()).toEqual({ notBefore: near.notBefore, deliverBy: near.deliverBy });
		hub.modes.set(ACCOUNT_B, "full");
		await hub.tick();
		expect(hub.body.nextDue()).toEqual({ notBefore: held.notBefore, deliverBy: near.deliverBy });
	});

	it("names the start that comes next once the near items are sent or missed", async () => {
		const hub = new TickHub();
		const far = hub.add({ notBefore: START + 3 * 60 * MINUTE });
		hub.add();
		hub.add({ notBefore: START - 60 * MINUTE });
		await hub.tick();
		expect(hub.sent).toHaveLength(1);
		expect(hub.body.nextDue()).toEqual({ notBefore: far.notBefore, deliverBy: null });
	});

	it("names a time to look again when the next start can't be read", async () => {
		const hub = new TickHub();
		hub.add({ notBefore: START + 3 * 60 * MINUTE });
		hub.fault = (call) => {
			if (call === "nextDue") throw new Error("damaged row");
		};
		await hub.tick();
		expect(hub.body.nextDue()).toEqual({ notBefore: START + LEAD, deliverBy: null });
		expect(hub.errors).toEqual(["SCHEDULER_STORE"]);
	});

	it("looks again at once after a resume, without telling the same hold twice", async () => {
		const hub = new TickHub();
		hub.add();
		hub.read = async () => {
			throw new Error("offline");
		};
		hub.loop.start();
		await hub.run(2 * SECOND);
		expect([hub.checks.length, hub.reads.length]).toEqual([1, 1]);
		hub.loop.resumed();
		await hub.run(SECOND);
		expect([hub.checks.length, hub.reads.length]).toEqual([2, 2]);
		expect(hub.told).toHaveLength(1);
		const [held] = hub.body.holds();
		expect(held?.sinceWall).toBeLessThan(START + SECOND);
		hub.items.clear();
		hub.loop.wake();
		await hub.run(SECOND);
		await hub.loop.stop();
		expect(hub.body.holds()).toEqual([]);
	});

	it("works through a thousand due items of ten accounts within its budget", async () => {
		const hub = new TickHub();
		hub.pageSize = 40;
		for (let account = 0; account < 10; account++)
			for (let n = 0; n < 100; n++)
				hub.add({ accountId: ulidFor(5_000 + account), deliverBy: START + 60 * MINUTE });
		const before = hub.clock.mono;
		await hub.tick();
		expect(hub.clock.mono - before).toBeLessThanOrEqual(15_000);
		expect(hub.claims).toHaveLength(10);
		hub.loop.start();
		await hub.run(20 * SECOND);
		await hub.loop.stop();
		const claims = Map.groupBy(hub.claims, ({ request }) => request.accountId);
		expect([...claims.values()].map((list) => list.length >= 9)).toEqual(Array(10).fill(true));
		expect(hub.unguarded).toEqual([]);
	});
});
