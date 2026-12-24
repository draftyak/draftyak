import { createSlackReadFake } from "@draftyak/fakes/slack";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
	admitSlackCheck,
	admitSlackSync,
	holdSlackMethod,
	NO_SLACK_READS,
	planSlackReads,
	type SlackConversationReads,
	type SlackReadDecision,
	type SlackReadFacts,
	type SlackReadMethod,
} from "../../src/channels/slack/budget.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY = "conversations.history";
const INFO = "conversations.info";

const syncHistory = (facts: SlackReadFacts, now: number): SlackReadDecision =>
	admitSlackSync(facts, HISTORY, [], now);

/** Fails a test whose budget never says wait, instead of letting it run forever. */
function bounded(count: number): number {
	if (count > 5_000) throw new Error("DYTEST budget never waits");
	return count;
}

function usedUp(now = NOW): SlackReadFacts {
	let facts = NO_SLACK_READS;
	for (let calls = 0; ; bounded(++calls)) {
		const decision = admitSlackCheck(facts, HISTORY, now);
		if (decision.state === "wait") return facts;
		facts = decision.facts;
	}
}

describe("Slack's limits", () => {
	it.each<[string, SlackReadMethod[], number]>([
		["all Tier 3 methods together", [HISTORY, INFO, "conversations.replies", "users.info"], 50],
		["auth.test", ["auth.test"], 100],
	])("never starts more calls a minute with %s than Slack allows for one", (_, methods, limit) => {
		const times: number[] = [];
		let facts = NO_SLACK_READS;
		for (let now = NOW, turn = 0; now < NOW + 5 * MINUTE; bounded(++turn)) {
			const decision = admitSlackCheck(facts, methods[turn % methods.length] ?? HISTORY, now);
			if (decision.state === "run") {
				facts = decision.facts;
				times.push(now);
			} else now = decision.until;
		}

		const busiest = Math.max(
			...times.map((from) => times.filter((at) => at >= from && at < from + MINUTE).length),
		);
		expect(busiest).toBeLessThanOrEqual(limit);
		expect(times.length).toBeGreaterThan(5 * limit * 0.85);
	});

	it("gives the same answer after a restart", async () => {
		const facts = usedUp();
		const before = syncHistory(facts, NOW);
		expect(before.state).toBe("wait");

		vi.resetModules();
		const restarted = await import("../../src/channels/slack/budget.ts");
		const stored = JSON.parse(JSON.stringify(facts)) as SlackReadFacts;
		expect(restarted.admitSlackSync(stored, HISTORY, [], NOW)).toEqual(before);
	});

	it("allows neither syncing nor a check a new burst after the clock was set back", () => {
		const facts = usedUp(NOW + DAY);
		const check: typeof syncHistory = (stored, now) => admitSlackCheck(stored, INFO, now);
		for (const admit of [syncHistory, check]) {
			const first = admit(facts, NOW);
			if (first.state !== "run") throw new Error("DYTEST read was not allowed");
			const second = admit(first.facts, NOW);
			expect(second.state).toBe("wait");
			if (second.state === "wait") expect(second.until).toBeLessThan(NOW + 10_000);
		}
	});
});

describe("room for send checks", () => {
	interface Check {
		readonly dueAt: number;
		readonly planned: boolean;
	}
	/** Runs two reads per check, with syncing trying first at every moment, and times both. */
	function simulate(checks: readonly Check[], syncing: boolean) {
		const open = checks
			.flatMap((check) => [check, check])
			.sort((a, b) => a.dueAt - b.dueAt || Number(b.planned) - Number(a.planned));
		const checkStarts: number[] = [];
		let synced = 0;
		let facts = NO_SLACK_READS;
		for (let now = NOW; open.length > 0 && now < NOW + 10 * MINUTE; ) {
			const next = [open[0]?.dueAt ?? now];
			while (syncing) {
				const known = new Set(open.filter((check) => check.planned || check.dueAt < now));
				const decision = admitSlackSync(
					facts,
					HISTORY,
					[...known].map((c) => c.dueAt),
					now,
				);
				if (decision.state === "wait") {
					next.push(decision.until);
					break;
				}
				facts = decision.facts;
				bounded(++synced);
			}
			while (open[0] && open[0].dueAt <= now) {
				const decision = admitSlackCheck(facts, INFO, now);
				if (decision.state === "wait") {
					next[0] = decision.until;
					break;
				}
				facts = decision.facts;
				checkStarts.push(now);
				open.shift();
				next[0] = open[0]?.dueAt ?? now;
			}
			now = Math.max(now + 1, Math.min(...next));
		}
		return { checkStarts, synced };
	}

	it("starts every check exactly when it would start without syncing", () => {
		const offset = fc.integer({ min: 0, max: MINUTE });
		let synced = 0;
		fc.assert(
			fc.property(fc.array(offset, { maxLength: 12 }), offset, (planned, unplanned) => {
				const checks = [
					...planned.map((at) => ({ dueAt: NOW + at, planned: true })),
					{ dueAt: NOW + unplanned, planned: false },
				];
				const withSync = simulate(checks, true);
				synced += withSync.synced;
				expect(withSync.checkStarts).toEqual(simulate(checks, false).checkStarts);
			}),
			{ numRuns: 300 },
		);
		expect(synced).toBeGreaterThan(300);
	});

	it.each<[string, number[], "run" | "wait"]>([
		["waits while a check is due", [NOW], "wait"],
		["waits when two checks are coming up", [NOW + 1_000, NOW + 2_000], "wait"],
		["goes on before a single check", [NOW + 1_000], "run"],
		["goes on when the checks are an hour away", [NOW + HOUR, NOW + HOUR], "run"],
	])("syncing %s", (_, checksDueAt, state) => {
		const decision = admitSlackSync(NO_SLACK_READS, HISTORY, checksDueAt, NOW);
		expect(decision.state).toBe(state);
		if (decision.state === "wait") expect(decision.until).toBeLessThan(NOW + 10_000);
	});
});

describe("Retry-After", () => {
	it.each<[string, unknown, number]>([
		["seconds", "30", 30_000],
		["a date", new Date(NOW + 45_000).toUTCString(), 45_000],
		["no header", undefined, MINUTE],
		["an unreadable header", "soon", MINUTE],
		["zero", "0", 1_000],
		["a past date", new Date(NOW - HOUR).toUTCString(), 1_000],
		["a day", "86400", 15 * MINUTE],
	])("holds only the refused method for %s", (_, header, heldMs) => {
		const facts = holdSlackMethod(NO_SLACK_READS, HISTORY, header, NOW);
		const wait = { state: "wait", until: NOW + heldMs };
		expect(syncHistory(facts, NOW)).toEqual(wait);
		expect(admitSlackCheck(facts, HISTORY, NOW + heldMs - 1)).toEqual(wait);
		expect(admitSlackCheck(facts, HISTORY, NOW + heldMs).state).toBe("run");
		expect(admitSlackCheck(facts, INFO, NOW).state).toBe("run");
	});

	it("keeps the longer hold when two calls are refused", () => {
		const first = holdSlackMethod(NO_SLACK_READS, HISTORY, "60", NOW);
		const both = holdSlackMethod(first, HISTORY, "5", NOW + 1_000);
		expect(syncHistory(both, NOW + 30_000)).toEqual({ state: "wait", until: NOW + MINUTE });
	});

	it("doesn't stretch a hold to the day the clock was set back", () => {
		const facts = holdSlackMethod(NO_SLACK_READS, HISTORY, "30", NOW + DAY);
		const decision = syncHistory(facts, NOW);
		if (decision.state !== "run") throw new Error("DYTEST read was not allowed");
		expect(syncHistory(decision.facts, NOW + DAY).state).toBe("run");
		const refusedAgain = holdSlackMethod(facts, HISTORY, "30", NOW);
		expect(syncHistory(refusedAgain, NOW)).toEqual({ state: "wait", until: NOW + 30_000 });
	});
});

describe("what to read next", () => {
	const row = (
		channelId: string,
		change: Partial<SlackConversationReads> = {},
	): SlackConversationReads => ({
		channelId,
		direct: channelId.startsWith("D"),
		lastMessageAt: NOW - HOUR,
		triedAt: NOW - HOUR,
		readAt: NOW - HOUR,
		...change,
	});
	const quiet = { lastMessageAt: NOW - 3 * DAY };

	it("puts direct messages first, then active channels, then the rest after an equal wait", () => {
		const { due } = planSlackReads(
			[row("CQUIET", quiet), row("CACTIVE"), row("DQUIET", quiet), row("DACTIVE")],
			NOW,
		);
		expect(due).toEqual(["DACTIVE", "DQUIET", "CACTIVE", "CQUIET"]);
	});

	it("reads a conversation it never tried before the others", () => {
		const fresh = { triedAt: null, readAt: null, lastMessageAt: null };
		const active = { ...fresh, lastMessageAt: NOW - HOUR };
		const { due } = planSlackReads(
			[row("DOLD"), row("CNEW", fresh), row("CNEWACTIVE", active), row("DNEW", fresh)],
			NOW,
		);
		expect(due).toEqual(["DNEW", "CNEWACTIVE", "CNEW", "DOLD"]);
	});

	it("moves a conversation that can't be read behind the others", () => {
		const broken = row("DBROKEN", { triedAt: NOW - 40_000, readAt: null });
		const plan = planSlackReads([broken, row("CACTIVE")], NOW);
		expect(plan).toEqual({ due: ["CACTIVE", "DBROKEN"], nextAt: null, delayMs: null });
	});

	it("leaves out what was read recently and says when the next one is due", () => {
		const rows = [
			row("DACTIVE", { triedAt: NOW - 10_000 }),
			row("CACTIVE", { triedAt: NOW - 10_000 }),
			row("CQUIET", { ...quiet, triedAt: NOW - 10 * MINUTE }),
		];
		expect(planSlackReads(rows, NOW)).toMatchObject({ due: [], nextAt: NOW + 20_000 });
		expect(planSlackReads(rows, NOW + 20_000).due).toEqual(["DACTIVE"]);
	});

	it("reports the age of the oldest complete read as the delay", () => {
		const rows = [row("DACTIVE", { readAt: NOW - 5_000 }), row("CACTIVE", { readAt: NOW - 7_000 })];
		expect(planSlackReads(rows, NOW).delayMs).toBe(7_000);
	});

	it("doesn't call the delay known without a complete read of everything", () => {
		expect(planSlackReads([row("DACTIVE"), row("CNEW", { readAt: null })], NOW).delayMs).toBeNull();
		expect(planSlackReads([row("DAHEAD", { readAt: NOW + 1 })], NOW).delayMs).toBeNull();
		expect(planSlackReads([], NOW)).toEqual({ due: [], nextAt: null, delayMs: null });
	});

	it("reads a conversation again when its last try lies in the future", () => {
		expect(planSlackReads([row("CAHEAD", { triedAt: NOW + DAY })], NOW).due).toEqual(["CAHEAD"]);
	});
});

describe("a workspace with 300 conversations", () => {
	const kinds = [
		{ prefix: "DACTIVE", kind: "im", count: 20, age: HOUR },
		{ prefix: "GQUIET", kind: "mpim", count: 40, age: 3 * DAY },
		{ prefix: "CACTIVE", kind: "public_channel", count: 40, age: HOUR },
		{ prefix: "CQUIET", kind: "private_channel", count: 200, age: 3 * DAY },
	] as const;
	const all = kinds.flatMap(({ prefix, kind, count, age }) =>
		Array.from({ length: count }, (_, index) => ({ id: `${prefix}${index}`, kind, age })),
	);

	async function sync(calls: number, minutes: number) {
		const fake = createSlackReadFake({
			nowMs: NOW,
			readBudget: { calls, windowMs: MINUTE },
			conversations: all.map(({ id, kind }) => ({
				id,
				name: `dytest-${id.toLowerCase()}`,
				kind,
				member: true,
				archived: false,
				sharing: "none",
				memberCount: 2,
			})),
		});
		const rows = new Map(
			all.map(({ id, kind, age }): [string, SlackConversationReads] => [
				id,
				{
					channelId: id,
					direct: kind === "im" || kind === "mpim",
					lastMessageAt: NOW - age,
					triedAt: null,
					readAt: null,
				},
			]),
		);
		const answers: { readonly id: string; readonly status: number }[] = [];
		let facts = NO_SLACK_READS;
		for (let steps = 0; fake.clock.now() < NOW + minutes * MINUTE; bounded(++steps)) {
			const now = fake.clock.now();
			const plan = planSlackReads([...rows.values()], now);
			const id = plan.due[0];
			if (!id) {
				fake.clock.set(plan.nextAt ?? now);
				continue;
			}
			const decision = syncHistory(facts, now);
			if (decision.state === "wait") {
				fake.clock.set(decision.until);
				continue;
			}
			facts = decision.facts;
			const response = await fake.fetch(`/api/${HISTORY}?channel=${id}&limit=100`);
			fake.recorder.takeRequests();
			answers.push({ id, status: response.status });
			const known = rows.get(id);
			if (!known) throw new Error("DYTEST conversation missing");
			rows.set(id, { ...known, triedAt: now, ...(response.ok ? { readAt: now } : {}) });
			if (response.status === 429)
				facts = holdSlackMethod(facts, HISTORY, response.headers.get("retry-after"), now);
		}
		return { answers, plan: planSlackReads([...rows.values()], fake.clock.now()) };
	}

	it("stays within Slack's limit, reads everything and keeps direct messages freshest", async () => {
		const { answers, plan } = await sync(50, 25);
		expect(answers.filter(({ status }) => status !== 200)).toEqual([]);

		const reads = (prefix: string): number[] =>
			all
				.filter(({ id }) => id.startsWith(prefix))
				.map(({ id }) => answers.filter((answer) => answer.id === id).length);
		expect(Math.min(...reads("DACTIVE"))).toBeGreaterThan(3 * Math.max(...reads("CACTIVE")));
		expect(Math.min(...reads("GQUIET"), ...reads("CACTIVE"))).toBeGreaterThan(5);
		expect(Math.min(...reads("CQUIET"))).toBeGreaterThanOrEqual(1);
		expect(plan.delayMs).toBeGreaterThan(0);
		expect(plan.delayMs).toBeLessThan(25 * MINUTE);
	});

	it("waits out Retry-After when Slack allows less than it publishes", async () => {
		const { answers } = await sync(20, 10);
		const refused = answers.flatMap(({ status }, index) => (status === 429 ? [index] : []));
		expect(refused.length).toBeGreaterThan(5);
		for (const index of refused.slice(0, -1)) expect(answers[index + 1]?.status).toBe(200);
		expect(answers.filter(({ status }) => status === 200).length).toBeGreaterThanOrEqual(200);
	});
});

describe("stored facts and input", () => {
	const facts = NO_SLACK_READS;
	const row = {
		channelId: "CDYTEST",
		direct: true,
		lastMessageAt: null,
		triedAt: null,
		readAt: null,
	};
	it.each<[string, () => unknown]>([
		["missing facts", () => admitSlackCheck(undefined as never, HISTORY, NOW)],
		["a fact it doesn't know", () => admitSlackCheck({ ...facts, at: NOW } as never, HISTORY, NOW)],
		[
			"a damaged refill time",
			() => admitSlackCheck({ ...facts, fullAt: { tier3: -1 } }, INFO, NOW),
		],
		[
			"a damaged hold",
			() => admitSlackCheck({ ...facts, heldUntil: { [HISTORY]: Number.NaN } }, HISTORY, NOW),
		],
		[
			"an allowance it doesn't know",
			() => admitSlackCheck({ ...facts, fullAt: { tier9: NOW } } as never, HISTORY, NOW),
		],
		["a method it has no limit for", () => admitSlackSync(facts, "chat.update" as never, [], NOW)],
		["a hold for such a method", () => holdSlackMethod(facts, "toString" as never, "1", NOW)],
		["syncing without the checks", () => admitSlackSync(facts, HISTORY, undefined as never, NOW)],
		["a damaged check time", () => admitSlackSync(facts, HISTORY, [Number.NaN], NOW)],
		["a damaged clock", () => admitSlackCheck(facts, HISTORY, Number.NaN)],
		["an id Slack doesn't use", () => planSlackReads([{ ...row, channelId: "../DYTEST" }], NOW)],
		["a conversation of unknown kind", () => planSlackReads([{ ...row, direct: 1 as never }], NOW)],
		["a missing last try", () => planSlackReads([{ ...row, triedAt: undefined as never }], NOW)],
	])("refuses %s", (_, work) => {
		expect(work).toThrow(
			expect.objectContaining({ name: "SlackCoreError", code: "INVALID_INPUT" }),
		);
	});
});
