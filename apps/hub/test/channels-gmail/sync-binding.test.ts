import { describe, expect, it } from "vitest";
import {
	type GmailCallOutcome,
	type GmailChannelReply,
	type GmailSyncServicesOptions,
	gmailSyncServices,
	runGmailCall,
} from "../../src/channels/gmail/sync-binding.ts";
import { FakeClock, settle } from "../kernel/fake-clock.ts";

const TRANSIENT = { kind: "error", error: { code: "TRANSIENT" } };

function start(options: { deadlineMs?: number; totalMs?: number; renew?: () => void } = {}) {
	const clock = new FakeClock();
	const stop = new AbortController();
	const { promise, resolve, reject } = Promise.withResolvers<GmailChannelReply>();
	let signal: AbortSignal | undefined;
	let progressed: (() => void) | undefined;
	let result: GmailCallOutcome | undefined;
	let renewals = 0;
	void runGmailCall({
		clock,
		deadlineMs: options.deadlineMs ?? 120_000,
		totalMs: options.totalMs,
		signal: stop.signal,
		renew: () => {
			renewals++;
			options.renew?.();
		},
		call: (value, moved) => {
			signal = value;
			progressed = moved;
			return promise;
		},
	}).then((value) => {
		result = value;
	});
	return {
		clock,
		stop,
		resolve,
		reject,
		signal: () => signal,
		progressed: () => progressed?.(),
		result: () => result,
		renewals: () => renewals,
		async pass(ms: number) {
			for (let left = ms; left > 0; left -= 5_000) {
				await settle();
				clock.advance(Math.min(left, 5_000));
			}
			await settle();
		},
	};
}

async function answer(raw: unknown): Promise<GmailCallOutcome | undefined> {
	const run = start();
	run.resolve(raw as GmailChannelReply);
	await settle();
	return run.result();
}

describe("one plugin call", () => {
	it("passes on a result and an error with what they cost", async () => {
		const value = { changes: [] };
		expect(await answer({ kind: "result", value, units: 7 })).toEqual({
			kind: "result",
			value,
			units: 7,
		});
		expect(await answer({ kind: "result", value })).toEqual({ kind: "result", value });
		expect(
			await answer({
				kind: "error",
				error: { code: "RATE_LIMITED", retryAfterMs: 90_000, detail: "DYTEST detail" },
				units: 2,
			}),
		).toEqual({
			kind: "error",
			error: { code: "RATE_LIMITED", retryAfterMs: 90_000 },
			units: 2,
		});
	});

	it("never lets a provider hold an account for more than a day", async () => {
		expect(
			await answer({ kind: "error", error: { code: "TRANSIENT", retryAfterMs: 1e15 } }),
		).toEqual({ kind: "error", error: { code: "TRANSIENT", retryAfterMs: 86_400_000 } });
	});

	it("treats every unusable reply as an ordinary failed call and runs none of it", async () => {
		let ran = false;
		const trap = () => {
			ran = true;
			return "result";
		};
		for (const raw of [
			undefined,
			null,
			"result",
			[],
			{},
			{ kind: "result" },
			{ kind: "result", value: {}, extra: 1 },
			{ kind: "result", value: {}, units: -1 },
			{ kind: "result", value: {}, units: 1.5 },
			{ kind: "error", error: { code: "NOPE" } },
			{ kind: "error", error: { code: "TRANSIENT", retryAfterMs: -5 } },
			{ kind: "error" },
			{ kind: "stale" },
			Object.defineProperty({ value: {} }, "kind", { get: trap, enumerable: true }),
			new Proxy({ kind: "result", value: {} }, { ownKeys: trap as never }),
		])
			expect(await answer(raw)).toEqual(TRANSIENT);
		expect(ran).toBe(false);
	});

	it("treats a rejected and a throwing call as failed", async () => {
		const rejected = start();
		rejected.reject(new Error("DYTEST plugin exit"));
		await settle();
		expect(rejected.result()).toEqual(TRANSIENT);
		const outcome = await runGmailCall({
			clock: new FakeClock(),
			deadlineMs: 1_000,
			signal: new AbortController().signal,
			renew: () => {},
			call: () => {
				throw new Error("DYTEST not installed");
			},
		});
		expect(outcome).toEqual(TRANSIENT);
	});

	it("keeps the lease alive every ten seconds until the plugin answers", async () => {
		const run = start();
		for (let tick = 1; tick <= 5; tick++) {
			await settle();
			run.clock.advance(10_000);
			await settle();
			expect(run.renewals()).toBe(tick);
		}
		expect(run.result()).toBeUndefined();
		run.resolve({ kind: "result", value: 1 });
		await settle();
		expect(run.result()).toEqual({ kind: "result", value: 1 });
		expect(run.signal()?.aborted).toBe(false);
	});

	it("cancels the call and drops a late answer once the job is no longer current", async () => {
		const run = start({
			renew: () => {
				throw new Error("DYTEST lease lost");
			},
		});
		await settle();
		run.clock.advance(10_000);
		await settle();
		expect(run.signal()?.aborted).toBe(true);
		expect(run.result()).toBeUndefined();
		run.resolve({ kind: "result", value: "late" });
		await settle();
		expect(run.result()).toEqual({ kind: "stale" });
	});

	it("gives up at the deadline, waiting only briefly for a plugin that does not stop", async () => {
		const run = start({ deadlineMs: 25_000 });
		for (const ms of [10_000, 10_000, 5_000]) {
			await settle();
			run.clock.advance(ms);
		}
		await settle();
		expect(run.signal()?.aborted).toBe(true);
		expect(run.result()).toBeUndefined();
		run.clock.advance(5_000);
		await settle();
		expect(run.result()).toEqual(TRANSIENT);
	});

	it("gives a call that gets on more time, but never more than its total", async () => {
		const run = start({ deadlineMs: 25_000, totalMs: 60_000 });
		for (let piece = 0; piece < 2; piece++) {
			await run.pass(20_000);
			run.progressed();
		}
		await run.pass(15_000);
		run.progressed();
		await run.pass(4_999);
		expect(run.signal()?.aborted).toBe(false);
		await run.pass(1);
		expect(run.signal()?.aborted).toBe(true);
		run.resolve({ kind: "result", value: "late" });
		await settle();
		expect(run.result()).toEqual(TRANSIENT);
	});

	it("gives up a call that stands still, however much of its total is left", async () => {
		const run = start({ deadlineMs: 25_000, totalMs: 60_000 });
		await run.pass(10_000);
		run.progressed();
		await run.pass(24_999);
		expect(run.signal()?.aborted).toBe(false);
		await run.pass(1);
		expect(run.signal()?.aborted).toBe(true);
	});

	it("gives a call without a total no more time for getting on", async () => {
		const run = start({ deadlineMs: 25_000 });
		await run.pass(20_000);
		run.progressed();
		await run.pass(5_000);
		expect(run.signal()?.aborted).toBe(true);
	});

	it("stops at once with the worker", async () => {
		const run = start();
		await settle();
		run.stop.abort();
		run.resolve({ kind: "result", value: "late" });
		await settle();
		expect(run.signal()?.aborted).toBe(true);
		expect(run.result()).toEqual({ kind: "cancelled" });
		const never = await runGmailCall({
			clock: run.clock,
			deadlineMs: 1_000,
			signal: run.stop.signal,
			renew: () => {},
			call: () => Promise.reject(new Error("must not be called")),
		});
		expect(never).toEqual({ kind: "cancelled" });
	});
});

it("works on the hub's own journal of scans when it is given one", () => {
	const other = Object.freeze({ jobs: {}, clock: new FakeClock() });
	const options = other as unknown as GmailSyncServicesOptions;
	const { cursors, engine, pages } = gmailSyncServices(options);
	const services = gmailSyncServices({ ...options, scans: { cursors, engine, pages } });
	expect(services.cursors).toBe(cursors);
	expect(services.engine).toBe(engine);
	expect(services.pages).toBe(pages);
	expect(gmailSyncServices(options).cursors).not.toBe(cursors);
});
