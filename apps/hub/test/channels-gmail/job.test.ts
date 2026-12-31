import type { Account } from "@draftyak/protocol/entities/account";
import { afterEach, describe, expect, it } from "vitest";
import {
	type GmailAccountTask,
	GmailPolling,
	GmailSyncWorkers,
	type GmailTaskStep,
} from "../../src/channels/gmail/job.ts";
import { readGmailPollJournal } from "../../src/channels/gmail/poll-journal.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import {
	DAY_MS,
	held,
	type Mailbox,
	mail,
	mailbox,
	NOW,
	page,
	refusal,
	reply,
} from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
const running: GmailSyncWorkers[] = [];
afterEach(async () => {
	for (const workers of running.splice(0)) await workers.stop();
	for (const f of opened.splice(0)) await f.cleanup();
});

/** Runs every step that is ready, ending the zero-length waits between them. */
async function drain(box: Mailbox): Promise<void> {
	for (let turn = 0; turn < 10; turn++) {
		await settle(1);
		box.clock.advance(0);
	}
	await settle();
}

const HOUR_MS = 3_600_000;
const WORKED = { worked: true, waitMs: 0 };
const idle = (waitMs: number) => ({ worked: false, waitMs });

describe("polling", () => {
	async function setup() {
		const box = await mailbox(opened);
		const stop = new AbortController();
		let services = box.services;
		let current = new GmailPolling(services);
		/** The same one until the hub is started again. */
		const polling = () => {
			if (services !== box.services) {
				services = box.services;
				current = new GmailPolling(services);
			}
			return current;
		};
		const step = () => polling().step(box.ref(), stop.signal);
		/** Moves time in the steps polling asks for until the next call is made. */
		const untilCall = async (limitMs: number): Promise<number> => {
			const before = box.calls.length;
			let waited = 0;
			for (let turn = 0; turn < 300; turn++) {
				const { worked, waitMs } = await step();
				if (box.calls.length > before) return waited;
				if (worked) continue;
				if (waited >= limitMs) return Number.POSITIVE_INFINITY;
				box.clock.advance(waitMs);
				waited += waitMs;
			}
			throw new Error("Polling neither called nor waited");
		};
		return { box, polling, step, untilCall };
	}

	it("asks at once for a new account and then every thirty seconds", async () => {
		const { box, step, untilCall } = await setup();
		for (let id = 100; id < 104; id++) box.answers.push(reply(page(`gh1.p.${id}`)));
		expect(await untilCall(0)).toBe(0);
		expect(await step()).toEqual(idle(15_000));
		expect(await untilCall(60_000)).toBe(30_000);
		expect(await untilCall(60_000)).toBe(30_000);
		box.clock.advance(29_999);
		expect(await step()).toEqual(idle(1));
	});

	it("reads every page of a pass without a pause and counts them as one poll", async () => {
		const { box, step } = await setup();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1)], true)),
			reply(page("gi1.c.two", [mail(2)], true)),
			reply(page("gh1.p.100", [mail(3)])),
		);
		for (let left = 3; left > 0; left--) expect(await step()).toEqual(WORKED);
		expect(await step()).toEqual(idle(15_000));
		expect(box.f.store.read((sql) => readGmailPollJournal(sql, box.ref())?.revision)).toBe(2);
		expect(box.messages()).toHaveLength(3);
	});

	it("backs off, honours the provider's own wait and starts a new series after a pause", async () => {
		const { box, polling, untilCall } = await setup();
		box.answers.push(refusal("RATE_LIMITED", 90_000));
		expect(await untilCall(0)).toBe(0);
		const waits: number[] = [];
		for (let attempt = 2; attempt <= 9; attempt++) {
			box.answers.push(refusal("TRANSIENT"));
			// Asking to resume shortens none of these waits, not even the pause at the end.
			polling().resume(box.ref());
			waits.push(await untilCall(HOUR_MS));
		}
		expect(waits.map((ms) => ms / 1_000)).toEqual([90, 60, 120, 240, 480, 900, 900, 900]);
		box.answers.push(reply(page("gh1.p.100")), reply(page("gh1.p.101")));
		expect(await untilCall(HOUR_MS)).toBe(60_000);
		expect(box.state()).toMatchObject({ historyId: "100", stopCode: null });
		expect(await untilCall(HOUR_MS)).toBe(30_000);
	});

	it("asks every quarter of an hour after an exceeded limit and never gives up", async () => {
		const { box, polling, untilCall } = await setup();
		box.answers.push(reply(page("gh1.p.100", [mail(1)])));
		expect(await untilCall(0)).toBe(0);
		const waits: number[] = [];
		for (let attempt = 1; attempt <= 10; attempt++) {
			box.answers.push(refusal("QUOTA_EXCEEDED"));
			waits.push(await untilCall(HOUR_MS));
			polling().resume(box.ref());
		}
		expect(waits.map((ms) => ms / 1_000)).toEqual([30, ...Array(9).fill(900)]);
		expect(box.state()).toMatchObject({ historyId: "100", stopCode: null });
		box.answers.push(reply(page("gh1.p.101", [mail(2)])));
		expect(await untilCall(HOUR_MS)).toBe(900_000);
		expect(box.state()).toMatchObject({ historyId: "101", stopCode: null });
		expect(box.messages()).toHaveLength(2);
	});

	it.each(["AUTH_EXPIRED", "PERMISSION_DENIED", "INVALID_INPUT", "UNSUPPORTED"] as const)(
		"goes on after %s with growing pauses, also when the hub is started again",
		async (code) => {
			const { box, untilCall } = await setup();
			box.answers.push(refusal(code), reply(page("gi1.c.one", [mail(1)], true)), refusal(code));
			expect([await untilCall(0), await untilCall(HOUR_MS)]).toEqual([0, 30_000]);
			expect(await untilCall(0)).toBe(0);
			box.answers.push(reply(page("gh1.p.100", [mail(2)])));
			await box.restart();
			expect(await untilCall(HOUR_MS)).toBe(60_000);
			const paged = box.calls.map(({ request }) => "cursor" in request);
			expect(paged).toEqual([false, false, true, true]);
			expect(box.messages()).toHaveLength(2);
			const waits: number[] = [];
			for (let attempt = 1; attempt <= 9; attempt++) {
				box.answers.push(refusal(code));
				waits.push((await untilCall(HOUR_MS)) / 1_000);
				await box.restart();
			}
			expect(waits).toEqual([30, 30, 60, 120, 240, 480, 900, 900, 900]);
			box.answers.push(reply(page("gh1.p.101", [mail(3)])));
			expect(await untilCall(HOUR_MS)).toBe(60_000);
			expect(box.messages()).toHaveLength(3);
			expect(box.state()).toMatchObject({ historyId: "101", stopCode: null });
		},
	);

	it("rests when page after page is given out without a read, or without a change", async () => {
		const { box, untilCall } = await setup();
		box.answers.push(reply(page("gh1.p.100")));
		await untilCall(0);
		/** The wait before each of the pages that has one. */
		const waits = async (pages: readonly (readonly [changes: number, units: number])[]) => {
			const found: [page: number, waitMs: number][] = [];
			for (const [n, [changes, units]] of pages.entries()) {
				const mails = Array.from({ length: changes }, (_, id) => mail(id + 1));
				box.answers.push(reply(page(`DYTEST-${box.calls.length}`, mails, true), units));
				const waited = await untilCall(HOUR_MS);
				if (waited > 0) found.push([n, waited]);
			}
			return found;
		};
		// The rest of a long page of changes comes at once, and the plugin has it without a read.
		const long = [7, 142] as const;
		expect(await waits([long, [493, 0], long, [493, 0], [7, 0], [1, 0], [1, 0]])).toEqual([
			[0, 30_000],
			[6, 30_000],
		]);
		expect(await waits([long, ...Array.from({ length: 22 }, () => [0, 2] as const)])).toEqual([
			[22, 60_000],
		]);
		box.answers.push(reply(page("gh1.p.200")), reply(page("gh1.p.201")));
		expect([await untilCall(HOUR_MS), await untilCall(HOUR_MS)]).toEqual([0, 30_000]);
		expect(box.state()).toMatchObject({ historyId: "201", stopCode: null });
	});

	it("stops on revoked access, says why, and goes on when it is resumed", async () => {
		const { box, polling, untilCall } = await setup();
		box.answers.push(reply(page("gh1.p.100", [mail(1)])), refusal("AUTH_REVOKED"));
		await untilCall(0);
		await untilCall(60_000);
		expect(polling().status(box.ref())).toEqual({
			historyId: "100",
			syncedAt: NOW,
			stopCode: "AUTH_REVOKED",
		});
		expect(await untilCall(HOUR_MS)).toBe(Number.POSITIVE_INFINITY);
		expect(box.messages()).toHaveLength(1);
		box.answers.push(reply(page("gh1.p.120", [mail(2)])));
		polling().resume(box.ref());
		expect(polling().status(box.ref()).stopCode).toBeNull();
		expect(await untilCall(0)).toBe(0);
		expect(box.calls.at(-1)?.request).toEqual({ mode: "delta", cursor: "gh1.p.100" });
		expect(box.messages()).toHaveLength(2);
	});

	it("stops a listing that has as many pages as it may, and says why", async () => {
		const { box, polling, step, untilCall } = await setup();
		box.answers.push(
			reply(page("gi1.w.one", [mail(1)], true)),
			reply(page("gi1.w.two", [mail(2)], true)),
		);
		expect(await step()).toEqual(WORKED);
		box.f.store.write((sql) => sql.run("UPDATE sync_scans SET ordinal=4095"));
		expect(await step()).toEqual(WORKED);
		expect(polling().status(box.ref()).stopCode).toBe("UNSUPPORTED");
		expect(await untilCall(HOUR_MS)).toBe(Number.POSITIVE_INFINITY);
		expect(box.messages()).toHaveLength(1);
		// Asked for again, it goes on with the same page instead of the first.
		polling().resume(box.ref());
		box.answers.push(reply(page("gh1.p.100", [mail(2)])));
		expect(await untilCall(0)).toBe(0);
		expect(box.calls.at(-1)?.request).toMatchObject({ mode: "initial", cursor: "gi1.w.one" });
		expect(polling().status(box.ref())).toMatchObject({ historyId: "100", stopCode: null });
		expect(box.messages()).toHaveLength(2);
	});

	it("resumes an idle poll now but never cuts a provider's wait short", async () => {
		const { box, polling, untilCall } = await setup();
		box.answers.push(
			reply(page("gh1.p.100")),
			refusal("RATE_LIMITED", 300_000),
			reply(page("gh1.p.101")),
		);
		await untilCall(0);
		polling().resume(box.ref());
		expect(await untilCall(0)).toBe(0);
		polling().resume(box.ref());
		expect(await untilCall(HOUR_MS)).toBe(300_000);
	});

	it("keeps its due time and an unfinished pass across a restart", async () => {
		const { box, step, untilCall } = await setup();
		box.answers.push(
			reply(page("gi1.c.one", [mail(1)], true)),
			reply(page("gh1.p.100", [mail(2)])),
			reply(page("gh1.p.101")),
		);
		expect(await step()).toEqual(WORKED);
		await box.restart();
		expect(await untilCall(0)).toBe(0);
		expect(box.calls.at(-1)?.request).toMatchObject({ mode: "initial", cursor: "gi1.c.one" });
		box.clock.advance(10_000);
		await box.restart();
		expect(await untilCall(HOUR_MS)).toBe(20_000);
	});

	it("does not wait for a due time the clock was set back from", async () => {
		const { box, untilCall } = await setup();
		box.clock.setWall(NOW + 400 * DAY_MS);
		box.answers.push(reply(page("gh1.p.100")), reply(page("gh1.p.101")));
		await untilCall(0);
		box.clock.setWall(NOW);
		expect(await untilCall(0)).toBe(0);
	});

	it("ends a wait on time although the clock was set back meanwhile", async () => {
		const { box, untilCall } = await setup();
		box.answers.push(
			refusal("RATE_LIMITED", 600_000),
			refusal("TRANSIENT"),
			reply(page("gh1.p.100")),
		);
		expect(await untilCall(0)).toBe(0);
		expect(await untilCall(240_000)).toBe(Number.POSITIVE_INFINITY);
		box.clock.setWall(NOW - 6 * HOUR_MS);
		expect(await untilCall(HOUR_MS)).toBe(360_000);
		// It was no success, so the next failure is the second one.
		expect(await untilCall(HOUR_MS)).toBe(60_000);
		expect(box.state()).toMatchObject({ historyId: "100", stopCode: null });
	});

	describe("after a start with a clock that is hours ahead", () => {
		const AHEAD_MS = 5 * HOUR_MS;
		/** A mailbox in the middle of a pass, on a computer that was off for the night. */
		async function ahead(...pages: ReturnType<typeof reply>[]) {
			const h = await setup();
			h.box.answers.push(...pages);
			for (let left = pages.length; left > 0; left--) await h.untilCall(HOUR_MS);
			h.box.clock.advance(9 * HOUR_MS);
			await h.box.restart();
			const { clock } = h.box;
			clock.setWall(clock.wall + AHEAD_MS);
			return { ...h, setRight: () => clock.setWall(clock.wall - AHEAD_MS) };
		}
		const quiet = () => reply(page("gh1.p.100"));

		it.each([
			["after a poll", quiet, false],
			["after a poll and a restart", quiet, true],
			["after a failed poll", () => refusal("TRANSIENT"), false],
			["after a failed poll and a restart", () => refusal("TRANSIENT"), true],
		])("goes on %s once it is set right", async (_name, first, again) => {
			const { box, setRight, step, untilCall } = await ahead(quiet(), quiet());
			box.answers.push(first());
			expect(await untilCall(0)).toBe(0);
			await step();
			box.clock.advance(5_000);
			setRight();
			if (again) await box.restart();
			box.answers.push(reply(page("gh1.p.101", [mail(1)])));
			expect(await untilCall(HOUR_MS)).toBeLessThanOrEqual(30_000);
			expect(box.messages()).toHaveLength(1);
		});

		it("still waits as long as Google asked, also after a restart", async () => {
			const { box, setRight, untilCall } = await ahead(quiet(), quiet());
			box.answers.push(refusal("RATE_LIMITED", HOUR_MS));
			expect(await untilCall(0)).toBe(0);
			setRight();
			await box.restart();
			box.answers.push(quiet());
			expect(await untilCall(HOUR_MS)).toBe(HOUR_MS);
		});

		it("goes on when it is set right while the first poll runs", async () => {
			const { box, setRight, untilCall } = await ahead(quiet(), quiet());
			box.answers.push(() => {
				setRight();
				return refusal("TRANSIENT");
			});
			expect(await untilCall(0)).toBe(0);
			await box.restart();
			box.answers.push(reply(page("gh1.p.101", [mail(1)])));
			expect(await untilCall(HOUR_MS)).toBe(30_000);
			expect(box.messages()).toHaveLength(1);
		});

		it("goes on with a listing that stored a page before it is set right", async () => {
			const { box, setRight, untilCall } = await ahead(reply(page("gi1.w.one", [mail(1)], true)));
			box.answers.push(reply(page("gi1.w.two", [mail(2)], true)));
			expect(await untilCall(0)).toBe(0);
			setRight();
			box.answers.push(reply(page("gh1.p.100", [mail(3)])));
			expect(await untilCall(HOUR_MS)).toBe(0);
			expect(box.calls.at(-1)?.request).toMatchObject({ mode: "initial", cursor: "gi1.w.two" });
			expect(box.messages()).toHaveLength(3);
		});

		it("goes on with a page during which the hub was killed before it is set right", async () => {
			const { box, setRight, step, untilCall } = await ahead(
				reply(page("gi1.w.one", [mail(1)], true)),
			);
			const lost = held();
			box.answers.push(lost.answer);
			const running = step();
			await settle();
			await box.restart();
			lost.end(refusal("TRANSIENT"));
			await running;
			setRight();
			box.answers.push(reply(page("gh1.p.100", [mail(2)])));
			expect(await untilCall(HOUR_MS)).toBeLessThanOrEqual(30_000);
			expect(box.calls.at(-1)?.request).toMatchObject({ mode: "initial", cursor: "gi1.w.one" });
			expect(box.messages()).toHaveLength(2);
		});
	});

	it("does nothing for an account that is no longer connected", async () => {
		const { box, step } = await setup();
		const { f } = box;
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, f.generation),
		);
		expect(await step()).toEqual(idle(5_000));
		expect(box.calls).toEqual([]);
	});
});

describe("account workers", () => {
	class Task implements GmailAccountTask {
		readonly log: string[];
		readonly name: string;
		readonly requested: boolean;
		readonly steps: (GmailTaskStep | (() => Promise<GmailTaskStep>))[] = [];
		readonly signals: AbortSignal[] = [];
		constructor(log: string[], name: string, requested = false) {
			this.log = log;
			this.name = name;
			this.requested = requested;
		}
		step(account: { accountId: string }, signal: AbortSignal): Promise<GmailTaskStep> {
			this.log.push(`${this.name}:${account.accountId}`);
			this.signals.push(signal);
			const next = this.steps.shift() ?? idle(15_000);
			return typeof next === "function" ? next() : Promise.resolve(next);
		}
	}

	async function setup(
		box: Mailbox,
		tasks: readonly GmailAccountTask[],
		options: { served?: (account: Account) => boolean; paused?: () => boolean } = {},
	) {
		const workers = new GmailSyncWorkers({
			services: box.services,
			devices: box.f.devices,
			served: options.served ?? (() => true),
			tasks,
			gate: { state: () => "running" },
			...(options.paused ? { paused: options.paused } : {}),
		});
		running.push(workers);
		workers.start();
		await settle();
		return workers;
	}
	const add = (box: Mailbox, overrides = {}) => {
		const account = box.f.email({ address: "dytest-second@example.invalid", ...overrides });
		box.f.database.write((scope) => box.f.accounts.create(scope, account));
		return account;
	};

	it("runs one worker for each connected account the plugin serves", async () => {
		const box = await mailbox(opened);
		const log: string[] = [];
		const other = add(box, { alias: "dytest-other-plugin" });
		add(box, { alias: "dytest-leaving", status: "disconnecting" });
		const workers = await setup(box, [new Task(log, "sync")], {
			served: ({ id }) => id !== other.id,
		});
		expect(workers.running()).toEqual([box.ref()]);
		expect(log).toEqual([`sync:${box.f.account.id}`]);
		const second = add(box, { alias: "dytest-second" });
		workers.wake();
		await settle();
		expect(
			workers
				.running()
				.map(({ accountId }) => accountId)
				.sort(),
		).toEqual([box.f.account.id, second.id].sort());
	});

	it("takes the most urgent work first after every piece of work", async () => {
		const box = await mailbox(opened);
		const log: string[] = [];
		const bodies = new Task(log, "body");
		const sync = new Task(log, "sync");
		const later = new Task(log, "later");
		bodies.steps.push(WORKED, idle(9_000));
		sync.steps.push(WORKED, idle(4_000));
		later.steps.push(idle(6_000));
		await setup(box, [bodies, sync, later]);
		await drain(box);
		expect(log.map((entry) => entry.split(":")[0])).toEqual([
			"body",
			"body",
			"sync",
			"body",
			"sync",
			"later",
		]);
		log.length = 0;
		box.clock.advance(3_999);
		await settle();
		expect(log).toEqual([]);
		box.clock.advance(1);
		await settle();
		expect(log).toHaveLength(3);
	});

	it("goes on with requested work alone while syncing is paused", async () => {
		const box = await mailbox(opened);
		const log: string[] = [];
		let paused = true;
		const workers = await setup(box, [new Task(log, "body", true), new Task(log, "sync")], {
			paused: () => paused,
		});
		expect(log).toEqual([`body:${box.f.account.id}`]);
		paused = false;
		workers.wake(box.f.account.id);
		await settle();
		expect(log.slice(1)).toEqual([`body:${box.f.account.id}`, `sync:${box.f.account.id}`]);
	});

	it("gives a changed account a new worker only after its old step has ended", async () => {
		const box = await mailbox(opened);
		const { f } = box;
		const log: string[] = [];
		const task = new Task(log, "sync");
		const { promise, resolve } = Promise.withResolvers<GmailTaskStep>();
		task.steps.push(() => promise);
		const workers = await setup(box, [task]);
		const before = box.ref();
		f.account = { ...f.account, historyLimitDays: 14 };
		f.generation = f.database.write((scope) =>
			f.accounts.replace(scope, f.account, f.generation),
		).generation;
		workers.wake();
		await settle();
		expect(task.signals[0]?.aborted).toBe(true);
		expect(workers.running()).toEqual([before]);
		expect(log).toHaveLength(1);
		resolve(idle(0));
		await settle(6);
		expect(workers.running()).toEqual([box.ref()]);
		expect(log).toHaveLength(2);
	});

	it("cancels the running page of a removed account and stores nothing of it", async () => {
		const box = await mailbox(opened);
		const { f } = box;
		const call = held();
		box.answers.push(call.answer);
		const polling = new GmailPolling(box.services);
		const workers = await setup(box, [polling]);
		expect(box.calls).toHaveLength(1);
		f.database.write((scope) =>
			f.accounts.replace(scope, { ...f.account, status: "disconnecting" }, f.generation),
		);
		workers.wake();
		await settle();
		expect(call.signal()?.aborted).toBe(true);
		call.end(reply(page("gh1.p.100", [mail(1)])));
		await settle(6);
		expect(workers.running()).toEqual([]);
		expect(box.rows("SELECT * FROM content_messages")).toEqual([]);
	});

	it("waits for the running step when it is stopped", async () => {
		const box = await mailbox(opened);
		const task = new Task([], "sync");
		const { promise, resolve } = Promise.withResolvers<GmailTaskStep>();
		task.steps.push(() => promise);
		const workers = await setup(box, [task]);
		let stopped = false;
		const stopping = workers.stop().then(() => {
			stopped = true;
		});
		await settle();
		expect(task.signals[0]?.aborted).toBe(true);
		expect(stopped).toBe(false);
		resolve(WORKED);
		await stopping;
		expect(workers.running()).toEqual([]);
		box.clock.advance(60_000);
		await settle();
		expect(task.signals).toHaveLength(1);
	});
});
