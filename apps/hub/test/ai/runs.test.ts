import { copyFileSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftingError } from "../../src/ai/errors.ts";
import {
	type DraftDestination,
	type DraftNotes,
	type DraftRun,
	type DraftRunFailure,
	type DraftRunRecord,
	type DraftRunStart,
	NativeDraftRuns,
} from "../../src/ai/runs.ts";
import { EventLog } from "../../src/events/log.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { JOB_LEASE_MS, JobQueue } from "../../src/jobs/queue.ts";
import type { Clock } from "../../src/kernel/clock.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import { openEncrypted } from "../../src/store/open.ts";
import type { HubStore } from "../../src/store/store.ts";
import { ACCOUNT, fixture, OWNER, testId } from "../jobs/fixture.ts";
import { nativeBinding } from "../store/helpers.ts";

const PROMPT = "a".repeat(64),
	REPAIR = "b".repeat(64),
	MODEL = "dytest-model:1";
const NOTES: DraftNotes = {
	ownerNotes: "DYTEST-note: the price is a guess",
	needsOwnerInput: ["DYTEST-question: which day?"],
	omittedMessages: 3,
	truncatedCharacters: 1_200,
};
const RUN: DraftRunStart = {
	id: testId(10),
	ownerId: OWNER,
	accountId: ACCOUNT,
	draftId: testId(20),
	instanceId: testId(30),
	model: MODEL,
	promptSha256: PROMPT,
};
const DONE = { model: MODEL, usage: { input: 7, output: 3 }, draftRev: 2, notes: NOTES };
const DESTINATIONS: readonly DraftDestination[] = [
	"local",
	"local-network",
	"cloud-no-train",
	"cloud",
	"cloud-consumer-plan",
];

let f: Awaited<ReturnType<typeof fixture>>;
let clock: Clock;
let runs: NativeDraftRuns;
const copies: HubStore[] = [];
beforeEach(async () => {
	f = await fixture({ draftruns: HUB_NAMESPACES.draftruns });
	clock = { wallMs: () => f.clock.wall, monotonicMs: () => f.clock.monotonic };
	runs = new NativeDraftRuns(f.store, f.database, f.queue, clock);
});
afterEach(() => {
	for (const store of copies.splice(0)) store.close();
	f.cleanup();
});
const start = (input: Partial<DraftRunStart> = {}): DraftRun =>
	f.database.write((scope) => runs.start(scope, { ...RUN, ...input }));
const read = (runId = RUN.id, ownerId = OWNER): DraftRunRecord | undefined =>
	f.database.write((scope) => runs.read(scope, ownerId, runId));
const job = (jobId = RUN.id): string | undefined =>
	f.database.write((scope) => f.queue.get(scope, jobId)?.state);
const count = (table: "draft_runs" | "jobs"): number =>
	f.store.read((sql) => sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)?.n ?? -1);
/** The database as a crash at this moment leaves it. */
const crash = (): HubStore => {
	const image = path.join(f.dir, "crash.db");
	copyFileSync(f.filename, image);
	copyFileSync(`${f.filename}-wal`, `${image}-wal`);
	const store = f.reopen(image);
	copies.push(store);
	return store;
};
const refusal = (work: () => unknown): DraftingError => {
	try {
		work();
	} catch (error) {
		expect(error).toBeInstanceOf(DraftingError);
		return error as DraftingError;
	}
	throw new Error("Nothing was refused");
};

it("keeps a finished run with the model, the usage and the notes of its answer", () => {
	const run = start();
	expect(read()).toEqual({
		...RUN,
		state: "RUNNING",
		reason: null,
		attempts: 1,
		repairPromptSha256: null,
		destination: null,
		answerModel: null,
		usage: null,
		retryAt: null,
		draftRev: null,
		notes: null,
		startedAt: 1_000_000,
		finishedAt: null,
	});
	expect(job()).toBe("RUNNING");
	f.clock.wall += 20_000;
	f.clock.monotonic += 20_000;
	f.database.write((scope) => runs.route(scope, run, "cloud"));
	f.database.write((scope) => runs.renew(scope, run));
	f.clock.wall += 20_000;
	f.clock.monotonic += 20_000;
	const ended = f.database.write((scope) => runs.succeed(scope, run, DONE));
	expect(ended).toEqual({
		...RUN,
		state: "SUCCEEDED",
		reason: null,
		attempts: 1,
		repairPromptSha256: null,
		destination: "cloud",
		answerModel: MODEL,
		usage: { input: 7, output: 3 },
		retryAt: null,
		draftRev: 2,
		notes: NOTES,
		startedAt: 1_000_000,
		finishedAt: 1_040_000,
	});
	expect(read()).toEqual(ended);
	expect(Object.isFrozen(ended) && Object.isFrozen(ended.notes)).toBe(true);
	expect(job()).toBe("SUCCEEDED");
});

it("counts one repair, never a second", () => {
	const run = start();
	f.database.write((scope) => runs.repair(scope, run, REPAIR));
	expect(read()).toMatchObject({ attempts: 2, promptSha256: PROMPT, repairPromptSha256: REPAIR });
	refusal(() => f.database.write((scope) => runs.repair(scope, run, PROMPT)));
	expect(read()).toMatchObject({ state: "RUNNING", attempts: 2, repairPromptSha256: REPAIR });
});

it.each<[DraftRunFailure, DraftRunRecord["state"]]>([
	["INVALID_OUTPUT", "FAILED"],
	["REFUSED", "FAILED"],
	["TRUNCATED", "FAILED"],
	["UNEXPECTED", "FAILED"],
	["KEY_REFUSED", "FAILED"],
	["REQUEST_REFUSED", "FAILED"],
	["RATE_LIMITED", "FAILED"],
	["QUOTA_EXCEEDED", "FAILED"],
	["TIMED_OUT", "FAILED"],
	["UNAVAILABLE", "FAILED"],
	["ROUTE_REFUSED", "FAILED"],
	["DRAFT_CHANGED", "FAILED"],
	["INTERRUPTED", "FAILED"],
	["CANCELLED", "CANCELLED"],
])("ends a run without a draft as %s", (reason, state) => {
	const run = start();
	const ended = f.database.write((scope) =>
		runs.finish(scope, run, reason, { usage: { input: null, output: 4 }, retryAfterMs: 5_000 }),
	);
	expect(ended).toMatchObject({
		state,
		reason,
		usage: { input: null, output: 4 },
		retryAt: 1_005_000,
		draftRev: null,
		answerModel: null,
		notes: null,
		finishedAt: 1_000_000,
	});
	expect(job()).toBe("CANCELLED");
	// The account is free for the next one.
	start({ id: testId(11) });
	expect(job(testId(11))).toBe("RUNNING");
});

it("never changes a run that has ended", () => {
	const run = start();
	const ended = f.database.write((scope) => runs.succeed(scope, run, DONE));
	for (const change of [
		() => f.database.write((scope) => runs.succeed(scope, run, { ...DONE, draftRev: 3 })),
		() => f.database.write((scope) => runs.finish(scope, run, "CANCELLED")),
		() => f.database.write((scope) => runs.repair(scope, run, REPAIR)),
		() => f.database.write((scope) => runs.route(scope, run, "local")),
		() => f.database.write((scope) => runs.renew(scope, run)),
	])
		expect(refusal(change).code).toBe("DRAFT_UNAVAILABLE");
	expect(read()).toEqual(ended);
	expect(job()).toBe("SUCCEEDED");
});

it("takes only its own handles", () => {
	const run = start();
	const other = new NativeDraftRuns(f.store, f.database, f.queue, clock);
	for (const [service, handle] of [
		[other, run],
		[runs, { ...run }],
		[runs, {}],
		[runs, new Proxy(run, {})],
	] as [NativeDraftRuns, DraftRun][])
		refusal(() => f.database.write((scope) => service.finish(scope, handle, "CANCELLED")));
	expect(read()?.state).toBe("RUNNING");
	const elsewhere = new WorkDatabase(f.store);
	expect(() => runs.assertDatabase(elsewhere)).toThrow(DraftingError);
	expect(() => new NativeDraftRuns(f.store, elsewhere, f.queue, clock)).toThrow();
	const astray = new NativeDraftRuns(crash(), f.database, f.queue, clock);
	refusal(() => f.database.write((scope) => astray.recover(scope)));
	expect(read()?.state).toBe("RUNNING");
});

it("leaves the live run of another service over the same store alone", () => {
	const run = start();
	const database = new WorkDatabase(f.store),
		queue = new JobQueue(database, new EventLog(database, () => f.clock.wall), clock),
		other = new NativeDraftRuns(f.store, database, queue, clock);
	expect(database.write((scope) => other.recover(scope))).toBe(0);
	const next = { ...RUN, id: testId(11), draftId: testId(21) };
	expect(refusal(() => database.write((scope) => other.start(scope, next))).code).toBe(
		"DRAFT_BUSY",
	);
	f.database.write((scope) => runs.succeed(scope, run, DONE));
	expect(read()?.state).toBe("SUCCEEDED");
});

it("shows a run to its owner only", () => {
	start();
	expect(read(RUN.id, testId(99))).toBeUndefined();
	expect(read(testId(98))).toBeUndefined();
	refusal(() => read("not-an-id"));
});

it("runs one job per account and one run per draft, and leaves nothing behind when it can't", () => {
	const sync = f.database.write((scope) => {
		f.queue.enqueue(scope, {
			id: testId(50),
			accountId: ACCOUNT,
			ownerId: OWNER,
			kind: "sync",
			refId: testId(51),
		});
		return f.queue.claim(scope, ACCOUNT);
	});
	if (!sync) throw new Error("DYTEST sync job was not claimed");
	expect(refusal(() => start()).code).toBe("ACCOUNT_BUSY");
	expect([count("draft_runs"), count("jobs")]).toEqual([0, 1]);
	f.database.write((scope) => f.queue.complete(scope, sync));

	const run = start();
	expect(refusal(() => start({ id: testId(11), draftId: testId(21) })).code).toBe("DRAFT_BUSY");
	expect(refusal(() => start({ id: testId(11), accountId: testId(5) })).code).toBe(
		"DRAFT_UNAVAILABLE",
	);
	expect([count("draft_runs"), count("jobs")]).toEqual([1, 2]);
	f.database.write((scope) => runs.finish(scope, run, "CANCELLED"));
	start({ id: testId(11) });
	expect(read(testId(11))?.state).toBe("RUNNING");
});

it("stops a run whose lease ran out, and can still end it", () => {
	const run = start();
	f.clock.wall += JOB_LEASE_MS;
	f.clock.monotonic += JOB_LEASE_MS;
	refusal(() => f.database.write((scope) => runs.renew(scope, run)));
	refusal(() => f.database.write((scope) => runs.succeed(scope, run, DONE)));
	expect(read()).toMatchObject({ state: "RUNNING", notes: null, draftRev: null });
	f.database.write((scope) => runs.finish(scope, run, "INTERRUPTED"));
	expect(read()).toMatchObject({ state: "FAILED", reason: "INTERRUPTED" });
});

it.each(DESTINATIONS)("sends every request of a run to %s once one went there", (destination) => {
	const run = start();
	const route = (to: DraftDestination) => f.database.write((scope) => runs.route(scope, run, to));
	route(destination);
	route(destination);
	for (const other of DESTINATIONS) if (other !== destination) refusal(() => route(other));
	expect(read()).toMatchObject({ state: "RUNNING", destination });
	f.database.write((scope) => runs.succeed(scope, run, DONE));
	expect(read()).toMatchObject({ state: "SUCCEEDED", destination });
});

it.each(["mcp-client", "cloud-tool", "Cloud", "cloud ", ""])(
	"never records %j as a run's destination",
	(unknown) => {
		const run = start();
		refusal(() => f.database.write((scope) => runs.route(scope, run, unknown as DraftDestination)));
		const set = "UPDATE main.draft_runs SET destination=?";
		expect(() => f.store.write((sql) => sql.run(set, [unknown]))).toThrow("CHECK");
		expect(read()).toMatchObject({ state: "RUNNING", destination: null });

		// A row that got past the table's own check isn't read.
		const other = openEncrypted({ filename: f.filename, nativeBinding }, f.key);
		try {
			other.pragma("ignore_check_constraints=ON");
			other.prepare(set).run(unknown);
		} finally {
			other.close();
		}
		expect(refusal(() => read()).code).toBe("DRAFT_UNAVAILABLE");
	},
);

it("ends a run a restart cut off, once, and never repeats it", () => {
	const run = start();
	const store = crash();
	// In this process the run goes on.
	expect(f.database.write((scope) => runs.recover(scope))).toBe(0);
	f.database.write((scope) => runs.succeed(scope, run, DONE));

	const database = new WorkDatabase(store),
		queue = new JobQueue(database, new EventLog(database, () => f.clock.wall), clock),
		restarted = new NativeDraftRuns(store, database, queue, clock);
	const seen = () => database.write((scope) => restarted.read(scope, OWNER, RUN.id));
	expect(seen()?.state).toBe("RUNNING");
	f.clock.wall += 5;
	expect(database.write((scope) => restarted.recover(scope))).toBe(1);
	expect(seen()).toMatchObject({
		state: "FAILED",
		reason: "INTERRUPTED",
		notes: null,
		draftRev: null,
		finishedAt: 1_000_005,
	});
	expect(database.write((scope) => queue.get(scope, RUN.id)?.state)).toBe("CANCELLED");
	expect(database.write((scope) => restarted.recover(scope))).toBe(0);
});

it("starts a new run for a draft whose last run a restart cut off", () => {
	start();
	const store = crash();
	const database = new WorkDatabase(store),
		queue = new JobQueue(database, new EventLog(database, () => f.clock.wall), clock),
		restarted = new NativeDraftRuns(store, database, queue, clock);
	database.write((scope) => restarted.start(scope, { ...RUN, id: testId(11) }));
	const states = database.write((scope) =>
		[RUN.id, testId(11)].map((runId) => restarted.read(scope, OWNER, runId)?.state),
	);
	expect(states).toEqual(["FAILED", "RUNNING"]);
});

it("gives up a run that couldn't be ended, so that its draft gets another one", () => {
	const run = start();
	runs.abandon(run);
	expect(read()?.state).toBe("RUNNING");
	start({ id: testId(11) });
	expect(read()).toMatchObject({ state: "FAILED", reason: "INTERRUPTED" });
	expect(job()).toBe("CANCELLED");
	refusal(() => f.database.write((scope) => runs.succeed(scope, run, DONE)));
});

it("refuses notes outside the contract without running their code", () => {
	const trap = vi.fn(() => "DYTEST-trap");
	const run = start();
	for (const notes of [
		{ ...NOTES, ownerNotes: "x".repeat(1_001) },
		{ ...NOTES, ownerNotes: "\ud800" },
		{ ...NOTES, needsOwnerInput: Array(6).fill("why?") },
		{ ...NOTES, needsOwnerInput: ["x".repeat(301)] },
		{ ...NOTES, omittedMessages: -1 },
		{ ...NOTES, truncatedCharacters: 0.5 },
		{ ...NOTES, prompt: "DYTEST-more" },
		{ ownerNotes: "only half", needsOwnerInput: [] },
		Object.defineProperty({ ...NOTES }, "ownerNotes", { enumerable: true, get: trap }),
		new Proxy({ ...NOTES }, { get: trap, ownKeys: () => [trap()] }),
		{ ...NOTES, toJSON: trap },
	]) {
		refusal(() =>
			f.database.write((scope) =>
				runs.succeed(scope, run, { ...DONE, notes: notes as unknown as DraftNotes }),
			),
		);
		expect(read()).toMatchObject({ state: "RUNNING", notes: null });
		expect(job()).toBe("RUNNING");
	}
	expect(trap).not.toHaveBeenCalled();
	f.database.write((scope) => runs.finish(scope, run, "INVALID_OUTPUT"));
	expect(read()?.reason).toBe("INVALID_OUTPUT");
});

it("refuses a start that isn't fully named", () => {
	for (const input of [
		{ id: "10" },
		{ ownerId: "" },
		{ draftId: "../20" },
		{ model: "two words" },
		{ model: "m".repeat(257) },
		{ promptSha256: "A".repeat(64) },
		{ promptSha256: "DYTEST prompt text" },
	])
		refusal(() => start(input));
	expect([count("draft_runs"), count("jobs")]).toEqual([0, 0]);
});

it("refuses a damaged row", () => {
	const run = start();
	f.database.write((scope) => runs.succeed(scope, run, DONE));
	for (const notes of [
		"{",
		'{"ownerNotes":"x"}',
		JSON.stringify({ ...NOTES, needsOwnerInput: [1] }),
		JSON.stringify({ ...NOTES, omittedMessages: "3" }),
	]) {
		f.store.write((sql) => sql.run("UPDATE main.draft_runs SET notes=?", [notes]));
		expect(refusal(() => read()).message).toBe("DRAFT_UNAVAILABLE");
	}
	expect(() =>
		f.store.write((sql) => sql.run("UPDATE main.draft_runs SET notes=?", ["x".repeat(16_385)])),
	).toThrow();
});

it("writes notes into the encrypted database only", () => {
	const run = start();
	f.database.write((scope) => runs.succeed(scope, run, DONE));
	const texts = [NOTES.ownerNotes, NOTES.needsOwnerInput[0] as string, "draft_runs"];
	expect(statSync(`${f.filename}-wal`).size).toBeGreaterThan(4_096);
	for (const suffix of ["", "-wal"]) {
		const bytes = readFileSync(f.filename + suffix);
		for (const text of texts) expect(bytes.includes(Buffer.from(text))).toBe(false);
	}
	// Jobs and events name the run and nothing more.
	const events = f.database.write((scope) =>
		f.events.page(scope, { userId: OWNER, afterSeq: 0 }),
	).events;
	expect(events.length).toBeGreaterThan(0);
	expect(JSON.stringify(events)).not.toContain("DYTEST");
	expect(events.every((event) => JSON.stringify(event).includes(RUN.id))).toBe(true);
});
