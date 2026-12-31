import { afterEach, describe, expect, it } from "vitest";
import {
	createGmailAccountFacts,
	createGmailChannelHooks,
	isGmailOutbound,
	newestGmailInbound,
} from "../../src/channels/gmail/preclaim.ts";
import { decodeGmailMessage, type GmailMessageFacts } from "../../src/channels/gmail/readback.ts";
import type { GmailReadOptions, GmailReadResult } from "../../src/channels/gmail/readback-http.ts";
import { newId } from "../../src/kernel/ids.ts";
import type {
	ChannelHooks,
	PreclaimObservation,
	PreclaimTarget,
	PreflightResult,
} from "../../src/outbox/scheduler-ports.ts";
import {
	decidePreclaim,
	PREFLIGHT_LEAD_MS,
	type PreclaimVerdict,
	type SendWindowMs,
	secondClock,
	watermarkMicros,
} from "../../src/outbox/scheduler-rules.ts";
import { fixture as proposals } from "../outbox/propose-fixture.ts";
import { ACCOUNT_A, observe as dated, FakeClock } from "../outbox/scheduler-fixture.ts";

const OWNER = "owner@draftyak.example",
	NOW = 1_800_000_000_000,
	MINUTE = 60_000;
const signal = (): AbortSignal => new AbortController().signal;
const message = (
	id: string,
	from: string,
	labelIds: readonly string[],
	internalDate: number | string,
) => ({
	id,
	threadId: "talk",
	labelIds,
	internalDate: String(internalDate),
	payload: { headers: [{ name: "From", value: from }] },
});
/** The hooks over a reader that answers this, at the time that Gmail's Date names. */
function setup(
	json: unknown,
	{
		shiftMs = 0,
		failure,
		...change
	}: Partial<Parameters<typeof createGmailChannelHooks>[0]> & {
		readonly shiftMs?: number | null;
		readonly failure?: Extract<GmailReadResult, { ok: false }>["failure"];
	} = {},
): { hooks: Required<ChannelHooks>; asked: { request: unknown; options: GmailReadOptions }[] } {
	const clock = new FakeClock(NOW),
		asked: { request: unknown; options: GmailReadOptions }[] = [],
		times = {
			requestWall: clock.wall,
			requestMono: clock.mono,
			responseWall: clock.wall,
			responseMono: clock.mono,
		};
	return {
		asked,
		hooks: createGmailChannelHooks({
			reader: {
				async read(accountId, request, _signal, options): Promise<GmailReadResult> {
					asked.push({ request, options });
					return failure
						? { ok: false, failure }
						: {
								ok: true,
								json,
								body: new Uint8Array(),
								date:
									shiftMs === null
										? null
										: dated(clock.wall + shiftMs, times, options.readId, accountId),
							};
				},
				drain: async () => {},
			},
			accounts: { address: () => OWNER },
			isSignedIn: () => true,
			dailyLimitReached: () => false,
			...change,
		}),
	};
}
const target = (threadId?: string, change: Partial<PreclaimTarget> = {}): PreclaimTarget => ({
	readId: newId(),
	outboxId: newId(),
	accountId: ACCOUNT_A,
	kind: "email",
	conversationId: threadId === undefined ? null : newId(),
	inboundWatermark: null,
	email: threadId === undefined ? {} : { threadId },
	...change,
});
const preflight = (hooks: Required<ChannelHooks>): Promise<PreflightResult> =>
	hooks.preflight(
		{
			readId: newId(),
			accountId: ACCOUNT_A,
			outboxIds: [newId()],
			earliestNotBefore: NOW + PREFLIGHT_LEAD_MS,
		},
		signal(),
	);
/** What the scheduler's own rules decide from one observation. */
function decide(
	observation: PreclaimObservation,
	watermark: number | null,
	window: SendWindowMs = { notBefore: NOW - 5_000, deliverBy: NOW + 600_000 },
): PreclaimVerdict {
	const second = secondClock(observation.date, { wall: NOW, mono: 1_000.25 }, ACCOUNT_A);
	return decidePreclaim({
		window,
		hubNow: NOW,
		immediate: false,
		accountMode: "full",
		holdIfNewInbound: true,
		watermark,
		observation: {
			complete: observation.complete,
			facts: observation.facts,
			newestInbound:
				observation.newestInbound === null
					? null
					: (watermarkMicros("email", observation.newestInbound) ?? null),
		},
		sampleUsable: second !== undefined,
		second,
	});
}

describe("reading a thread right before a claim", () => {
	const asked = NOW - 60 * MINUTE,
		talk = [
			message("ask", "a@mail.example", ["INBOX"], asked),
			message("mine", `Me <${OWNER}>`, ["SENT"], NOW - MINUTE),
		];

	it("holds a send when someone answered since it was approved", async () => {
		const at = target("talk"),
			quiet = setup({ id: "talk", messages: talk }),
			before = await quiet.hooks.preclaim(at, signal());
		expect(before).toMatchObject({
			complete: true,
			facts: "unchanged",
			newestInbound: String(asked),
			date: { readId: at.readId, accountId: ACCOUNT_A, dateMs: NOW },
		});
		expect(decide(before, asked * 1_000).kind).toBe("claim");
		expect(quiet.asked).toEqual([
			{
				request: { kind: "thread", id: "talk" },
				options: { lane: "claim", readId: at.readId, refreshAheadMs: 300_000, timeoutMs: 10_000 },
			},
		]);
		const answered = setup({
				id: "talk",
				messages: [...talk, message("answer", "a@mail.example", ["INBOX", "UNREAD"], asked + 1)],
			}),
			after = await answered.hooks.preclaim(target("talk"), signal());
		expect(after.newestInbound).toBe(String(asked + 1));
		expect(decide(after, asked * 1_000)).toMatchObject({ kind: "void", reason: "new_reply" });
	});

	it.each(["Owner@DraftYak.example", "OWNER@DRAFTYAK.EXAMPLE"])(
		"still sends after the owner's own later mail from %s",
		async (spelled) => {
			const { hooks } = setup({
					id: "talk",
					messages: [...talk, message("later", `Me <${spelled}>`, ["SENT"], NOW - 1)],
				}),
				seen = await hooks.preclaim(target("talk"), signal());
			expect(seen.newestInbound).toBe(String(asked));
			expect(decide(seen, asked * 1_000).kind).toBe("claim");
		},
	);

	it("sends neither early nor late when Gmail's clock differs from the hub's", async () => {
		const verdict = async (shiftMs: number, window?: SendWindowMs) => {
			const { hooks } = setup({ id: "talk", messages: talk }, { shiftMs });
			return decide(await hooks.preclaim(target("talk"), signal()), asked * 1_000, window);
		};
		expect((await verdict(0)).kind).toBe("claim");
		expect(await verdict(-60_000)).toMatchObject({ kind: "hold", hold: "early" });
		expect(await verdict(60_000, { notBefore: NOW, deliverBy: NOW + 30_000 })).toMatchObject({
			kind: "void",
			reason: "missed",
		});
		for (const shiftMs of [180_000, -180_000])
			expect(await verdict(shiftMs)).toMatchObject({ kind: "hold", hold: "skew" });
	});

	it("reports an unreadable or foreign thread as incomplete, which holds the send", async () => {
		for (const json of [
			{ id: "talk", messages: [] },
			{ id: "other", messages: [{ ...talk[0], threadId: "other" }] },
			{ id: "talk", messages: [{ id: "a" }] },
		]) {
			const seen = await setup(json).hooks.preclaim(target("talk"), signal());
			expect(seen).toMatchObject({ complete: false, newestInbound: null });
			expect(decide(seen, 0)).toMatchObject({ kind: "hold", hold: "read" });
		}
	});

	it("claims nothing without an answer or without Gmail's time", async () => {
		for (const failure of ["auth", "malformed", "not_found", "quota", "unavailable"] as const)
			await expect(
				setup({}, { failure }).hooks.preclaim(target("talk"), signal()),
			).rejects.toMatchObject({ code: "SCHEDULER_DATA" });
		await expect(
			setup({ id: "talk", messages: talk }, { shiftMs: null }).hooks.preclaim(
				target("talk"),
				signal(),
			),
		).rejects.toMatchObject({ code: "SCHEDULER_DATA" });
	});

	it("needs only the mailbox and Gmail's clock for a message without a conversation", async () => {
		const { hooks, asked: reads } = setup({ emailAddress: "owner@DraftYak.example" }),
			seen = await hooks.preclaim(target(), signal());
		expect(seen).toMatchObject({ complete: true, newestInbound: null });
		expect(decide(seen, null).kind).toBe("claim");
		expect(reads.map(({ request }) => request)).toEqual([{ kind: "profile" }]);
		// A conversation without its thread in Gmail could hide a reply.
		expect(
			await hooks.preclaim(target(undefined, { conversationId: newId() }), signal()),
		).toMatchObject({ complete: false });
	});

	it("refuses another mailbox, another channel and an account the hub no longer has", async () => {
		const refused = { code: "SCHEDULER_DATA" };
		await expect(
			setup({ emailAddress: "else@draftyak.example" }).hooks.preclaim(target(), signal()),
		).rejects.toMatchObject(refused);
		const { hooks, asked: reads } = setup(
			{ id: "talk", messages: talk },
			{ accounts: { address: () => undefined } },
		);
		await expect(hooks.preclaim(target("talk"), signal())).rejects.toMatchObject(refused);
		await expect(
			hooks.preclaim(target(undefined, { kind: "chat" }), signal()),
		).rejects.toMatchObject(refused);
		expect(reads).toEqual([]);
	});
});

describe("who wrote a message", () => {
	const facts = (labelIds: string[], from: string[], at = "5"): GmailMessageFacts => {
		const read = decodeGmailMessage(
			{
				id: "m",
				threadId: "t",
				labelIds,
				internalDate: at,
				payload: { headers: from.map((value) => ({ name: "From", value })) },
			},
			"m",
		);
		if (!read) throw new Error("DYTEST message required");
		return read;
	};

	it("is the owner only for sent mail from the account's own address", () => {
		expect(isGmailOutbound(facts(["SENT"], [`Me <${OWNER}>`]), OWNER)).toBe(true);
		for (const [labelIds, from] of [
			[["INBOX"], [OWNER]],
			[["SENT"], ["other@draftyak.example"]],
			[["SENT"], [OWNER, OWNER]],
			[["SENT"], [`${OWNER}, other@mail.example`]],
			[["SENT"], []],
			[["SENT", "SCHEDULED"], [OWNER]],
			[["SENT", "DRAFT"], [OWNER]],
		] as [string[], string[]][])
			expect(isGmailOutbound(facts(labelIds, from), OWNER)).toBe(false);
	});

	it("compares the address in any case, as for the stored mail", () => {
		for (const spelled of ["Owner@draftyak.example", OWNER.toUpperCase()]) {
			expect(isGmailOutbound(facts(["SENT"], [`Me <${spelled}>`]), OWNER)).toBe(true);
			expect(isGmailOutbound(facts(["SENT"], [OWNER]), spelled)).toBe(true);
			expect(isGmailOutbound(facts(["INBOX"], [spelled]), OWNER)).toBe(false);
			expect(isGmailOutbound(facts(["SENT"], [spelled, spelled]), OWNER)).toBe(false);
			expect(isGmailOutbound(facts(["SENT"], [`${spelled}, ${OWNER}`]), OWNER)).toBe(false);
		}
	});

	it("counts mail scheduled in Gmail as unknown and skips the owner's drafts", () => {
		const mine = facts(["SENT"], [OWNER], "9"),
			draft = facts(["DRAFT"], [OWNER], "8"),
			scheduled = facts(["SCHEDULED"], [OWNER], "7"),
			theirs = facts(["INBOX"], ["a@mail.example"], "6");
		expect(newestGmailInbound([mine, draft], OWNER)).toBeNull();
		expect(newestGmailInbound([mine, draft, theirs], OWNER)).toBe("6");
		expect(newestGmailInbound([scheduled, mine, draft, theirs], OWNER)).toBe("7");
	});
});

describe("the check fifteen minutes ahead", () => {
	const mailbox = { emailAddress: OWNER };

	it("refreshes the sign-in, reads the mailbox and reports Gmail's time", async () => {
		const { hooks, asked } = setup(mailbox);
		expect(await preflight(hooks)).toMatchObject({ ok: true, date: { dateMs: NOW } });
		expect(asked).toEqual([
			{
				request: { kind: "profile" },
				options: {
					lane: "claim",
					readId: expect.any(String),
					refreshAheadMs: 30 * MINUTE,
					timeoutMs: 15_000,
				},
			},
		]);
	});

	it.each([
		["auth", "auth"],
		["quota", "quota"],
		["unavailable", "unavailable"],
		["malformed", "probe"],
		["not_found", "probe"],
		["rejected", "probe"],
	] as const)("passes on that Gmail's answer was %s: %s", async (failure, named) => {
		expect(await preflight(setup(mailbox, { failure }).hooks)).toEqual({
			ok: false,
			failure: named,
		});
	});

	it("names what else would stop the send", async () => {
		const failure = async (json: unknown, change?: Parameters<typeof setup>[1]) => {
			const { hooks, asked } = setup(json, change),
				result = await preflight(hooks);
			return [result.ok ? "ok" : result.failure, asked.length];
		};
		expect(await failure({ emailAddress: "else@draftyak.example" })).toEqual(["probe", 1]);
		expect(await failure({})).toEqual(["probe", 1]);
		expect(await failure(mailbox, { shiftMs: null })).toEqual(["clock", 1]);
		expect(await failure(mailbox, { dailyLimitReached: () => true })).toEqual(["quota", 1]);
		// Without a sign-in or an account there is nothing to ask.
		expect(await failure(mailbox, { isSignedIn: () => false })).toEqual(["auth", 0]);
		expect(await failure(mailbox, { accounts: { address: () => undefined } })).toEqual(["auth", 0]);
	});
});

describe("the stored account", () => {
	let p: Awaited<ReturnType<typeof proposals>> | undefined;
	afterEach(async () => {
		await p?.close();
		p = undefined;
	});

	it("gives its mode and address only while it is an active mailbox", async () => {
		p = await proposals();
		const { account } = p.candidate(),
			chat = p.candidate({ channel: "chat" }).account,
			factsOf = (ownerUserId: string) =>
				createGmailAccountFacts({
					store: (p as NonNullable<typeof p>).native.store,
					accounts: (p as NonNullable<typeof p>).accounts,
					ownerUserId,
				}),
			facts = factsOf(account.userId);
		expect(facts.mode(account.id)).toBe("full");
		expect(facts.address(account.id)).toBe("dytest-owner@example.invalid");
		p.replaceAccount(account.id, (value) => ({ ...value, mode: "read_only" }));
		expect(facts.mode(account.id)).toBe("read_only");
		for (const id of [chat.id, newId(), "x"]) {
			expect(facts.mode(id)).toBe("unavailable");
			expect(facts.address(id)).toBeUndefined();
		}
		expect(factsOf(newId()).mode(account.id)).toBe("unavailable");
	});
});
