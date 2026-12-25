import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeProposalInput, NativeProposalProviders } from "../../src/outbox/propose.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, envelope, fixture, issue, native, proposal } = await import(
	"../identity/challenges-fixture.ts"
);
const {
	approveEarly,
	approveOnce,
	claim,
	copies,
	everything,
	itemRow,
	manyDrafts,
	refusal,
	restart,
	setWall,
	version,
} = await import("./claim-fixture.ts");
const { renderLocalWallTime } = await import("@draftyak/protocol/schedule");
const { newId } = await import("../../src/kernel/ids.ts");
const { expireNativeOutboxMissed, expireNativeOutboxPending } = await import(
	"../../src/outbox/propose.ts"
);
const { voidNativeOutboxItem } = await import("../../src/outbox/void.ts");

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Challenge = ReturnType<typeof issue>;
type Settings = Parameters<typeof fixture>[1];
const MINUTE = 60_000,
	HOUR = 3_600_000,
	DAY = 86_400_000;
const fixtures: Fixture[] = [];
async function setup(settings?: Settings): Promise<Fixture> {
	const f = await fixture(undefined, settings);
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	vi.unstubAllGlobals();
	for (const f of fixtures.splice(0)) await closeFixture(f);
});

/** The first whole minute that is at least this far ahead. */
const minuteIn = (f: Fixture, ahead: number): number =>
	Math.ceil((f.time.wall + ahead) / MINUTE) * MINUTE;
/** A schedule for this moment, with the local time that its zone has then. */
function at(notBefore: number, change: Partial<ScheduleAt> = {}): ScheduleAt {
	const { zone = "UTC" } = change;
	return {
		kind: "at",
		notBefore,
		zone,
		localWallTime: renderLocalWallTime(notBefore, zone),
		latenessSec: 900,
		holdIfNewInbound: true,
		...change,
	};
}
/** Another proposal of the same draft, by default for a send at once. */
const again = (
	f: Fixture,
	input: NativeProposalInput,
	schedule: NativeProposalInput["snapshot"]["schedule"] = { kind: "now" },
): NativeProposalInput => ({
	...input,
	snapshot: { ...input.snapshot, outbox: newId(f.time.wall), schedule },
});
const propose = (f: Fixture, input: NativeProposalInput) => f.target.propose(f.device.peer, input);
const accept = (f: Fixture, challenge: Challenge, changes?: Record<string, unknown>) =>
	f.challenges.accept(f.device.peer, challenge.kind, envelope(f, challenge, native.PIN, changes));
const stop = (f: Fixture, id: string) =>
	f.target.write((tx, scope) => voidNativeOutboxItem(f.target, tx, scope, id, "policy"));
const stored = (f: Fixture, id: string) => f.target.write((tx) => f.target.get(tx, id));
const states = (f: Fixture, ...ids: string[]) => ids.map((id) => itemRow(f, id).state);
const codeOf = (failure: unknown): unknown => (failure as { code?: unknown } | undefined)?.code;
/** The code of a refusal, which has to leave every table of the hub as it was. */
function refused(f: Fixture, work: () => unknown): unknown {
	const before = everything(f);
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(everything(f)).toEqual(before);
	return codeOf(failure);
}
/** The code of an approval that is refused without a look at its PIN, which changes nothing. */
async function refusedAtOnce(
	f: Fixture,
	challenge: Challenge,
	changes?: Record<string, unknown>,
): Promise<unknown> {
	const before = everything(f),
		code = await accept(f, challenge, changes).then(() => undefined, codeOf);
	expect(everything(f)).toEqual(before);
	return code;
}
/** The same after the right PIN. Only the burned challenge and two lines in the log may be left. */
async function refusedPin(f: Fixture, challenge: Challenge): Promise<unknown> {
	const { approval_challenges, audit_events, ...others } = everything(f) as Record<
			"approval_challenges" | "audit_events",
			Record<string, unknown>[]
		>,
		statement = Buffer.from(challenge.statement, "base64url"),
		line = (action: string) => expect.objectContaining({ action }),
		code = await accept(f, challenge).then(() => undefined, codeOf);
	expect(everything(f)).toEqual({
		...others,
		approval_challenges: approval_challenges.map((row) =>
			statement.equals(row.statement as Buffer) ? { ...row, burned_at: f.time.wall } : row,
		),
		audit_events: [
			...audit_events,
			line("pin.verified"),
			line(`challenge.refused.${String(code).toLowerCase()}`),
		],
		audit_meta: expect.anything(),
	});
	return code;
}

const OPEN = ["SCHEDULED", "PENDING_APPROVAL", "SENDING", "RETRY_WAIT", "UNKNOWN"] as const;
const ENDED = [
	"SENT",
	"FAILED",
	"NEEDS_REAPPROVAL",
	"CANCELLED",
	"REJECTED",
	"SUPERSEDED",
	"EXPIRED",
] as const;
/** A hub with this many open scheduled sends of one account, and five more drafts of it. */
async function crowd(open: number) {
	const hub = await setup(),
		notBefore = minuteIn(hub, 2 * MINUTE),
		window = { notBefore, deliverBy: notBefore + 900_000 },
		{ accountId, inputs, providers } = manyDrafts(hub, 6, { schedule: at(notBefore) }),
		services = restart(hub, providers),
		f: Fixture = { ...hub, ...services },
		[first, a, b, c, d, e] = inputs;
	if (!first || !a || !b || !c || !d || !e) throw new Error("DYTEST draft missing");
	const source = { id: propose(f, first).id, binding: first.binding };
	/** Adds copies in these states, because a hundred proposals that count each other take long. */
	const add = (
		count: number,
		among: readonly ((typeof OPEN)[number] | (typeof ENDED)[number])[] = OPEN,
		account = accountId,
		within?: SqlTransaction,
	): string[] =>
		copies(
			f,
			source,
			account,
			count,
			(index) => {
				const state = among[index % among.length];
				return state === "PENDING_APPROVAL"
					? {}
					: { state, stateReason: state === "NEEDS_REAPPROVAL" ? "policy" : null, ...window };
			},
			within,
		);
	add(open - 1);
	return { f, notBefore, providers, drafts: [a, b, c, d, e] as const, add };
}
/** The hub with something that happens in the write of every approval of this send. */
function duringApproval(
	hub: Fixture,
	providers: NativeProposalProviders,
	id: string,
	happens: (tx: SqlTransaction) => void,
): Fixture {
	const services = restart(hub, {
		...providers,
		facts: (tx, binding, current) => {
			// The approval is stored after the first checks and before the last ones.
			if (tx.get("SELECT 1 FROM main.approvals WHERE outbox_id=?", [id])) happens(tx);
			return providers.facts(tx, binding, current);
		},
	});
	return { ...hub, ...services };
}

describe("a hundred scheduled sends of an account", () => {
	it("are all that it takes, whatever has ended and whatever others have", async () => {
		const { f, notBefore, drafts, add } = await crowd(97),
			[a, b, c, d, e] = drafts,
			schedule = at(notBefore);
		add(ENDED.length, ENDED);
		add(5, OPEN, proposal(f, { schedule }).binding.accountId);
		// A send without a time takes no place.
		propose(f, again(f, e));
		for (const input of [a, b, c]) expect(propose(f, input).state).toBe("PENDING_APPROVAL");
		expect(refused(f, () => propose(f, d))).toBe("SCHEDULE_LIMIT");
		expect(propose(f, again(f, d)).state).toBe("PENDING_APPROVAL");
		expect(proposal(f, { schedule }).record.state).toBe("PENDING_APPROVAL");
	});

	it("let a draft replace its own send, and leave it the older one if there is no place", async () => {
		const { f, notBefore, drafts } = await crowd(99),
			[mine, other] = drafts,
			first = propose(f, mine).id,
			moved = propose(f, again(f, mine, at(notBefore + MINUTE))).id;
		expect(states(f, first, moved)).toEqual(["SUPERSEDED", "PENDING_APPROVAL"]);
		const older = propose(f, again(f, other)).id,
			{ lockId } = f.revisions.current(other.binding);
		expect(refused(f, () => propose(f, other))).toBe("SCHEDULE_LIMIT");
		// The older one has been replaced by then, so that nobody may keep what the refusal left.
		let caught: unknown;
		refused(f, () =>
			f.target.write((_tx, scope) => {
				try {
					f.target.proposeInTransaction(scope, f.device.peer, other);
				} catch (error) {
					caught = error;
				}
			}),
		);
		expect(codeOf(caught)).toBe("SCHEDULE_LIMIT");
		expect(lockId).not.toBeNull();
		expect(f.revisions.current(other.binding).lockId).toBe(lockId);
		expect(stored(f, older)).toMatchObject({ state: "PENDING_APPROVAL", lockId });
		await approveOnce(f, older);
		expect(states(f, older)).toEqual(["APPROVED"]);
	});

	it("give two waiting sends one last place, before the PIN and with it, once the other ends", async () => {
		const { f, drafts, add } = await crowd(98),
			[a, b, c] = drafts,
			[one, two] = [propose(f, a).id, propose(f, b).id],
			challenge = issue(f, one);
		// Sends that wait have a place too, so that no proposal brings the account to 101.
		expect(refused(f, () => propose(f, c))).toBe("SCHEDULE_LIMIT");
		add(1);
		for (const id of [one, two]) expect(refused(f, () => issue(f, id))).toBe("SCHEDULE_LIMIT");
		expect(await refusedPin(f, challenge)).toBe("SCHEDULE_LIMIT");
		expect(stop(f, one)).toBe(true);
		await approveOnce(f, two);
		expect(states(f, one, two)).toEqual(["NEEDS_REAPPROVAL", "SCHEDULED"]);
		expect(refused(f, () => propose(f, c))).toBe("SCHEDULE_LIMIT");
		expect(stop(f, two)).toBe(true);
		expect(propose(f, c).state).toBe("PENDING_APPROVAL");
	});

	it("are counted once more in the write that accepts the approval", async () => {
		const { f: hub, drafts, providers, add } = await crowd(99),
			{ id } = propose(hub, drafts[0]);
		let joining: Parameters<typeof add>[1];
		const f = duringApproval(hub, providers, id, (tx) => {
				if (joining) add(1, joining, undefined, tx);
				joining = undefined;
			}),
			refusedOne = issue(f, id);
		joining = OPEN;
		expect(await refusedPin(f, refusedOne)).toBe("STALE");
		expect(joining).toBeUndefined();
		const acceptedOne = issue(f, id);
		joining = ENDED;
		await accept(f, acceptedOne);
		expect(joining).toBeUndefined();
		expect(states(f, id)).toEqual(["SCHEDULED"]);
	});
});

describe("the time of a scheduled send", () => {
	it("is a whole minute, from one minute to thirty days after its proposal", async () => {
		const f = await setup({ undoWindowMs: 0 });
		for (const undoWindowMs of [0, 10_000, 30_000]) {
			const notBefore = minuteIn(f, 31 * DAY),
				draft = (ahead: number, change = 0): NativeProposalInput => {
					f.time.wall = notBefore - ahead;
					// The device asks for more time than it may get, so that the hub sets the end.
					return f.candidate({
						undoWindowMs,
						schedule: at(notBefore + change),
						expiresAt: notBefore + DAY,
					}).input;
				};
			for (const [ahead, fits] of [
				[30 * DAY + 1, false],
				[30 * DAY, true],
				[MINUTE, true],
				[MINUTE - 1, false],
			] as const) {
				const input = draft(ahead);
				if (fits)
					expect(propose(f, input)).toMatchObject({
						state: "PENDING_APPROVAL",
						expiresAt: Math.min(f.time.wall + DAY, notBefore - undoWindowMs),
					});
				else
					expect(
						refused(f, () => propose(f, input)),
						String(ahead),
					).toBe("PROPOSAL_STALE");
			}
			// If the hub took any shorter step that divides a minute, one of the last three would pass.
			for (const change of [-1, 1, 12_000, 20_000, 30_000]) {
				const input = draft(DAY, change);
				expect(
					refused(f, () => propose(f, input)),
					String(change),
				).toBe("PROPOSAL_STALE");
			}
		}
	});

	it("is more than its undo time and at most thirty days after its approval", async () => {
		const f = await setup({ undoWindowMs: 0 }),
			far = minuteIn(f, 31 * DAY);
		f.time.wall = far - 30 * DAY;
		const { id } = proposal(f, { schedule: at(far) });
		// Only a clock that was set back brings an approval before its proposal.
		f.time.wall--;
		expect(refused(f, () => issue(f, id))).toBe("STALE");
		f.time.wall++;
		await approveOnce(f, id);
		expect(stored(f, id)).toMatchObject({ state: "SCHEDULED", notBefore: far });

		for (const undoWindowMs of [0, 30_000]) {
			const notBefore = minuteIn(f, 2 * MINUTE),
				deliverBy = notBefore + DAY,
				end = notBefore - undoWindowMs,
				schedule = at(notBefore, { latenessSec: 86_400 }),
				inTime = proposal(f, { undoWindowMs, schedule }).id,
				late = proposal(f, { undoWindowMs, schedule }).id;
			setWall(f, end - 1);
			const challenge = issue(f, late);
			await approveOnce(f, inTime);
			expect(stored(f, inTime)).toMatchObject({ state: "SCHEDULED", notBefore, deliverBy });
			setWall(f, end);
			if (undoWindowMs > 0) expect(await refusedPin(f, challenge)).toBe("STALE");
			// Its window is still open for a whole day, but only for what was approved in time.
			for (const now of [end, notBefore, notBefore + 1, deliverBy, deliverBy + 1]) {
				setWall(f, now);
				expect(
					refused(f, () => issue(f, late)),
					String(now - notBefore),
				).toBe("STALE");
			}
			expect(stored(f, late)).toMatchObject({ state: "PENDING_APPROVAL", deliverBy: null });
		}
	});

	it("is checked once more in the write that accepts the approval", async () => {
		const { f: hub, drafts, providers } = await crowd(1),
			{ id, expiresAt } = propose(hub, drafts[0]);
		let writtenAt = expiresAt;
		const f = duringApproval(hub, providers, id, () => setWall(hub, writtenAt));
		setWall(f, expiresAt - 2);
		expect(await refusedPin(f, issue(f, id))).toBe("STALE");
		writtenAt--;
		setWall(f, expiresAt - 2);
		await approveOnce(f, id);
		expect(f.time.wall).toBe(expiresAt - 1);
		expect(states(f, id)).toEqual(["SCHEDULED"]);
	});

	it("opens a window that ends after the chosen lateness", async () => {
		const f = await setup(),
			notBefore = minuteIn(f, 2 * MINUTE),
			draft = (latenessSec: number) =>
				f.candidate({ schedule: at(notBefore, { latenessSec: latenessSec as 900 }) }).input,
			signed = (challenge: Challenge): unknown =>
				JSON.parse(Buffer.from(challenge.statement, "base64url").toString());
		for (const latenessSec of [0, 899, 901, 86_401]) {
			const input = draft(latenessSec);
			expect(
				refused(f, () => propose(f, input)),
				String(latenessSec),
			).toBe("PROPOSAL_STALE");
		}
		for (const latenessSec of [900, 3_600, 86_400])
			expect(signed(issue(f, propose(f, draft(latenessSec)).id))).toMatchObject({
				notBefore,
				deliverBy: notBefore + latenessSec * 1_000,
			});
		const deliverBy = notBefore + 14_400_000,
			{ id } = propose(f, draft(14_400)),
			challenge = issue(f, id);
		expect(signed(challenge)).toMatchObject({ notBefore, deliverBy });
		for (const change of [
			{ notBefore: notBefore - 1 },
			{ notBefore: notBefore + 1 },
			{ deliverBy: deliverBy - 1 },
			{ deliverBy: deliverBy + 1 },
		])
			expect(await refusedAtOnce(f, challenge, change), JSON.stringify(change)).toBe(
				"CHALLENGE_INVALID",
			);
		await accept(f, challenge);
		expect(stored(f, id)).toMatchObject({ state: "SCHEDULED", notBefore, deliverBy });
		const input = { outboxId: id, version: version(f, id), accountGeneration: 1 };
		for (const outside of [notBefore - 1, deliverBy + 1]) {
			setWall(f, outside);
			expect(refusal(f, input), String(outside - notBefore)).toBe("STALE");
		}
		setWall(f, deliverBy);
		expect(expireNativeOutboxMissed(f.target, id)).toBe(false);
		expect(claim(f, input)).toMatchObject({ claimedAt: deliverBy, notBefore, deliverBy });
	});
});

const offset = (minutes: number): string =>
	`${minutes < 0 ? "-" : "+"}${new Date(Math.abs(minutes) * MINUTE).toISOString().slice(11, 16)}`;
const wall = (instant: number, minutes: number): string =>
	new Date(instant + minutes * MINUTE).toISOString().slice(0, 16);

describe("the local time of a scheduled send", () => {
	it("fits its instant around both clock changes of a year in two time zones", async () => {
		const f = await setup();
		// They are from a past year, so that no new edition of the time zone data moves them.
		for (const [zone, change, before, after] of [
			["America/New_York", "2025-03-09T07:00Z", -300, -240],
			["America/New_York", "2025-11-02T06:00Z", -240, -300],
			["Australia/Lord_Howe", "2025-04-05T15:00Z", 660, 630],
			["Australia/Lord_Howe", "2025-10-04T15:30Z", 630, 660],
		] as const)
			for (const [notBefore, now, other] of [
				[Date.parse(change) - MINUTE, before, after],
				[Date.parse(change), after, before],
			] as const) {
				f.time.wall = notBefore - DAY;
				const { input } = f.candidate({ schedule: at(notBefore, { zone }) }),
					saying = (localWallTime: string) =>
						again(f, input, at(notBefore, { zone, localWallTime }));
				for (const wrong of [
					`${wall(notBefore, other)}${offset(other)}`,
					`${wall(notBefore, now)}${offset(other)}`,
					`${wall(notBefore + MINUTE, now)}${offset(now)}`,
				])
					expect(
						refused(f, () => propose(f, saying(wrong))),
						wrong,
					).toBe("LOCAL_TIME_MISMATCH");
				const right = `${wall(notBefore, now)}${offset(now)}`;
				expect(propose(f, saying(right)).state, right).toBe("PENDING_APPROVAL");
			}
	});

	it("is checked before the PIN and with it, in case its zone has changed or is gone", async () => {
		const f = await setup();
		f.time.wall = Date.parse("2025-07-01T12:00Z");
		const schedule = at(f.time.wall + 5 * MINUTE, { zone: "America/New_York" }),
			{ id } = proposal(f, { schedule }),
			{ Instant } = Reflect.get(globalThis, "Temporal") as {
				Instant: {
					fromEpochMilliseconds(instant: number): { toZonedDateTimeISO(zone: string): unknown };
				};
			};
		for (const [zone, code] of [
			// New York without its summer time, which is what Panama has.
			["America/Panama", "LOCAL_TIME_MISMATCH"],
			// A zone that the hub no longer knows.
			["America/Dytest", "STALE"],
		] as const) {
			const challenge = issue(f, id);
			vi.stubGlobal("Temporal", {
				Instant: {
					fromEpochMilliseconds: (instant: number) => ({
						toZonedDateTimeISO: () =>
							Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(zone),
					}),
				},
			});
			expect(
				refused(f, () => issue(f, id)),
				zone,
			).toBe(code);
			expect(await refusedPin(f, challenge), zone).toBe(code);
			vi.unstubAllGlobals();
		}
		expect(issue(f, id).statement).toBeTypeOf("string");
	});
});

describe("a hub without Temporal", () => {
	it("takes no new schedule, and sends what was approved before as it was approved", async () => {
		const f = await setup(),
			approved = await approveEarly(f, "at"),
			{ notBefore, deliverBy } = approved,
			before = stored(f, approved.id),
			schedule = at(notBefore + 5 * MINUTE),
			waiting = proposal(f, { schedule }).id,
			challenge = issue(f, waiting),
			fresh = f.candidate({ schedule }).input;
		vi.stubGlobal("Temporal", undefined);
		expect(refused(f, () => propose(f, fresh))).toBe("SCHEDULING_UNAVAILABLE");
		expect(refused(f, () => issue(f, waiting))).toBe("SCHEDULING_UNAVAILABLE");
		expect(await refusedPin(f, challenge)).toBe("SCHEDULING_UNAVAILABLE");
		// A send at once has no local time.
		expect(issue(f, propose(f, again(f, fresh)).id).statement).toBeTypeOf("string");
		expect(before).toMatchObject({ state: "SCHEDULED", notBefore, deliverBy });
		expect(stored(f, approved.id)).toEqual(before);
		setWall(f, notBefore);
		expect(claim(f, approved.input)).toMatchObject({
			item: { state: "SENDING", contentHash: before?.contentHash },
			notBefore,
			deliverBy,
		});
		vi.unstubAllGlobals();
		await approveOnce(f, waiting);
		expect(states(f, waiting)).toEqual(["SCHEDULED"]);
	});
});

describe("a clock that is set between the proposal and the approval", () => {
	it("lets nobody approve before the proposal or over thirty days ahead after a step back", async () => {
		const f = await setup(),
			far = minuteIn(f, 31 * DAY),
			proposedAt = far - 30 * DAY,
			notBefore = proposedAt + 5 * MINUTE;
		f.time.wall = proposedAt;
		const near = proposal(f, { schedule: at(notBefore) }).id,
			month = proposal(f, { schedule: at(far) }).id,
			challenge = issue(f, near);
		for (const back of [MINUTE, DAY]) {
			f.time.wall = proposedAt - back;
			expect(
				refused(f, () => issue(f, month)),
				String(back),
			).toBe("STALE");
			expect(await refusedAtOnce(f, challenge), String(back)).toBe("CHALLENGE_INVALID");
		}
		expect(await refusedPin(f, issue(f, near))).toBe("STALE");
		// With the right time again nothing is lost, and the window is the one that was proposed.
		f.time.wall = proposedAt;
		expect(issue(f, month).statement).toBeTypeOf("string");
		await approveOnce(f, near);
		expect(stored(f, near)).toMatchObject({
			state: "SCHEDULED",
			notBefore,
			deliverBy: notBefore + 900_000,
		});
	});

	it("moves no window and gives no send more time after a step forward", async () => {
		const f = await setup(),
			start = minuteIn(f, 0),
			times = { soon: start + 2 * MINUTE, today: start + 5 * HOUR, later: start + 2 * DAY },
			window = (notBefore: number) => ({
				state: "SCHEDULED",
				notBefore,
				deliverBy: notBefore + 900_000,
			});
		f.time.wall = start;
		const soon = proposal(f, { schedule: at(times.soon) }).id,
			today = proposal(f, { schedule: at(times.today) }).id,
			later = proposal(f, { schedule: at(times.later), expiresAt: times.later }).id,
			challenge = issue(f, soon);
		f.time.wall = times.soon - 10_000;
		expect(await refusedPin(f, challenge)).toBe("STALE");
		f.time.wall = start + 4 * HOUR;
		expect(refused(f, () => issue(f, soon))).toBe("STALE");
		await approveOnce(f, today);
		expect(stored(f, today)).toMatchObject(window(times.today));
		// A proposal ends after a day, even if its time is still ahead and the device asked for more.
		f.time.wall = start + DAY - 1;
		expect(issue(f, later).statement).toBeTypeOf("string");
		f.time.wall = start + DAY;
		expect(refused(f, () => issue(f, later))).toBe("STALE");
		expect(expireNativeOutboxPending(f.target, soon)).toBe(true);
		// What the wrong time has ended does not come back with the right one.
		f.time.wall = start;
		expect(refused(f, () => issue(f, soon))).toBe("STALE");
		await approveOnce(f, later);
		expect(stored(f, later)).toMatchObject(window(times.later));
		expect(states(f, soon, today)).toEqual(["EXPIRED", "SCHEDULED"]);
	});

	it("frees none of the hundred places, whichever way it is set", async () => {
		const { f, notBefore, drafts, add } = await crowd(99),
			[mine, other] = drafts,
			overdue = propose(f, mine).id,
			{ wall } = f.time;
		f.time.wall = notBefore + DAY;
		const expiresAt = notBefore + 2 * DAY,
			next = { ...again(f, other, at(expiresAt)), expiresAt };
		// All hundred are overdue, but only what has ended gives its place away.
		expect(refused(f, () => propose(f, next))).toBe("SCHEDULE_LIMIT");
		expect(expireNativeOutboxPending(f.target, overdue)).toBe(true);
		const { id } = propose(f, next);
		f.time.wall = wall - DAY;
		expect(issue(f, id).statement).toBeTypeOf("string");
		add(1);
		expect(refused(f, () => issue(f, id))).toBe("SCHEDULE_LIMIT");
	});
});
