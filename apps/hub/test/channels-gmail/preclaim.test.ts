import { afterEach, describe, expect, it } from "vitest";
import {
	createGmailAccountFacts,
	createGmailChannelHooks,
	isGmailOutbound,
	newestGmailInbound,
} from "../../src/channels/gmail/preclaim.ts";
import { decodeGmailMessage, type GmailMessageFacts } from "../../src/channels/gmail/readback.ts";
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
	sampleOfRead,
	secondClock,
	watermarkMicros,
} from "../../src/outbox/scheduler-rules.ts";
import { fixture as proposals } from "../outbox/propose-fixture.ts";
import { type GmailFixture, gmailFixture, OWNER } from "./send-fixture.ts";

let f: GmailFixture;
afterEach(async () => {
	await f?.close();
});

const signal = (): AbortSignal => new AbortController().signal;
const raw = (from: string): Uint8Array =>
	Buffer.from(
		[
			`From: ${from}`,
			`To: ${OWNER}`,
			"Subject: Talk",
			`Message-ID: <${newId()}@mail.example>`,
			"",
			"hi",
		].join("\r\n"),
	);
const hooks = (
	change: Partial<Parameters<typeof createGmailChannelHooks>[0]> = {},
): Required<ChannelHooks> =>
	createGmailChannelHooks({
		reader: f.reader,
		accounts: { address: () => OWNER },
		signInDeadline: () => null,
		dailyLimitReached: () => false,
		...change,
	}) as Required<ChannelHooks>;
const target = (threadId?: string, change: Partial<PreclaimTarget> = {}): PreclaimTarget => ({
	readId: newId(),
	outboxId: newId(),
	accountId: f.accountId,
	kind: "email",
	conversationId: threadId === undefined ? null : newId(),
	inboundWatermark: null,
	email: threadId === undefined ? {} : { threadId },
	...change,
});
const observe = (
	at: PreclaimTarget,
	change?: Parameters<typeof hooks>[0],
): Promise<PreclaimObservation> => f.online(() => hooks(change).preclaim(at, signal()));
const preflight = (change?: Parameters<typeof hooks>[0]): Promise<PreflightResult> =>
	f.online(() =>
		hooks(change).preflight(
			{
				readId: newId(),
				accountId: f.accountId,
				outboxIds: [newId()],
				earliestNotBefore: f.time.wall + PREFLIGHT_LEAD_MS,
			},
			signal(),
		),
	);
/** What the scheduler's own rules decide from one observation. */
function decide(
	observation: PreclaimObservation | undefined,
	watermark: number | null,
	window: SendWindowMs = { notBefore: f.time.wall - 5_000, deliverBy: f.time.wall + 600_000 },
): PreclaimVerdict {
	const second =
		observation &&
		secondClock(observation.date, { wall: f.time.wall, mono: f.time.mono }, f.accountId);
	return decidePreclaim({
		window,
		hubNow: f.time.wall,
		immediate: false,
		accountMode: "full",
		holdIfNewInbound: true,
		watermark,
		observation: observation && {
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
	const micros = (ms: number): number => ms * 1_000;

	it("holds a send when someone answered since it was approved", async () => {
		f = await gmailFixture();
		const asked = f.time.wall - 3_600_000;
		f.fake.addMessage({
			id: "ask",
			threadId: "talk",
			raw: raw("a@mail.example"),
			internalDate: asked,
		});
		f.fake.addMessage({
			id: "mine",
			threadId: "talk",
			raw: raw(OWNER),
			labelIds: ["SENT"],
			internalDate: f.time.wall - 60_000,
		});
		const at = target("talk"),
			before = await observe(at);
		expect(before).toMatchObject({
			complete: true,
			facts: "unchanged",
			newestInbound: String(asked),
			date: { readId: at.readId, accountId: f.accountId, dateMs: f.time.wall },
		});
		expect(sampleOfRead(before.date, at.readId, f.time.mono)).toBe(true);
		expect(decide(before, micros(asked)).kind).toBe("claim");
		f.fake.addMessage({
			id: "answer",
			threadId: "talk",
			raw: raw("a@mail.example"),
			labelIds: ["INBOX", "UNREAD"],
			internalDate: asked + 1,
		});
		const after = await observe(target("talk"));
		expect(after.newestInbound).toBe(String(asked + 1));
		expect(decide(after, micros(asked))).toMatchObject({ kind: "void", reason: "new_reply" });
	});

	it("reads fresh facts for every try", async () => {
		f = await gmailFixture();
		f.fake.addMessage({ id: "ask", threadId: "talk", raw: raw("a@mail.example") });
		await observe(target("talk"));
		await observe(target("talk"));
		expect(f.wire).toHaveLength(2);
		for (const { method, path } of f.wire) {
			expect(method).toBe("GET");
			expect(path.startsWith("/gmail/v1/users/me/threads/talk?")).toBe(true);
		}
	});

	it("sends neither early nor late when Gmail's clock differs from the hub's", async () => {
		f = await gmailFixture();
		f.fake.addMessage({
			id: "ask",
			threadId: "talk",
			raw: raw("a@mail.example"),
			internalDate: f.time.wall - 1,
		});
		const watermark = micros(f.time.wall - 1);
		let shift = 0;
		f.intercept = (_request, response) => {
			response.setHeader("date", new Date(f.time.wall + shift).toUTCString());
			return false;
		};
		const verdict = async (shiftMs: number, window?: SendWindowMs) => {
			shift = shiftMs;
			return decide(await observe(target("talk")), watermark, window);
		};
		const start = f.time.wall;
		expect((await verdict(0)).kind).toBe("claim");
		expect(await verdict(-60_000)).toMatchObject({ kind: "hold", hold: "early" });
		expect(await verdict(60_000, { notBefore: start, deliverBy: start + 30_000 })).toMatchObject({
			kind: "void",
			reason: "missed",
		});
		expect(await verdict(180_000)).toMatchObject({ kind: "hold", hold: "skew" });
		expect(await verdict(-180_000)).toMatchObject({ kind: "hold", hold: "skew" });
	});

	it("reports an unreadable or foreign thread as incomplete, which holds the send", async () => {
		f = await gmailFixture();
		for (const body of [
			'{"id":"talk","messages":[]}',
			'{"id":"other","messages":[{"id":"a","threadId":"other","internalDate":"1"}]}',
			'{"id":"talk","messages":[{"id":"a"}]}',
		]) {
			f.intercept = (_request, response) => {
				response.end(body);
				return true;
			};
			const seen = await observe(target("talk"));
			expect(seen).toMatchObject({ complete: false, newestInbound: null });
			expect(decide(seen, 0)).toMatchObject({ kind: "hold", hold: "read" });
		}
	});

	it.each([
		["the thread is gone", 404, {}],
		["the sign-in ended", 401, {}],
		["Gmail limits the account", 429, { "retry-after": "30" }],
		["Gmail fails", 503, {}],
		["the answer names no time", 200, { date: "" }],
	] as const)("claims nothing when %s", async (_name, status, headers) => {
		f = await gmailFixture();
		f.intercept = (_request, response) => {
			response.writeHead(status, headers);
			response.end('{"id":"talk","messages":[{"id":"a","threadId":"talk","internalDate":"1"}]}');
			return true;
		};
		await expect(observe(target("talk"))).rejects.toMatchObject({ code: "SCHEDULER_DATA" });
		expect(decide(undefined, 0)).toMatchObject({ kind: "hold", hold: "read" });
	});

	it("needs only the account and Gmail's clock for a message without a conversation", async () => {
		f = await gmailFixture();
		const seen = await observe(target());
		expect(seen).toMatchObject({ complete: true, newestInbound: null });
		expect(decide(seen, null).kind).toBe("claim");
		expect(f.wire.map(({ path }) => path)).toEqual(["/gmail/v1/users/me/profile"]);
		expect(await observe(target(undefined, { conversationId: newId() }))).toMatchObject({
			complete: false,
		});
	});

	it("refuses another mailbox, another channel and an account the hub no longer has", async () => {
		f = await gmailFixture();
		const refused = { code: "SCHEDULER_DATA" };
		await expect(
			observe(target(), { accounts: { address: () => "else@draftyak.example" } }),
		).rejects.toMatchObject(refused);
		f.wire.length = 0;
		await expect(observe(target(undefined, { kind: "chat" }))).rejects.toMatchObject(refused);
		await expect(
			observe(target("talk"), { accounts: { address: () => undefined } }),
		).rejects.toMatchObject(refused);
		expect(f.wire).toEqual([]);
	});

	it("still reads when other work has used up its share", async () => {
		f = await gmailFixture();
		f.fake.addMessage({ id: "ask", threadId: "talk", raw: raw("a@mail.example") });
		let background = 0;
		await f.online(async () => {
			for (;;) {
				const answer = await f.reader.read(
					f.accountId,
					{ kind: "search", query: "in:sent" },
					signal(),
					{
						purpose: "background",
					},
				);
				if (!answer.ok) return expect(answer.failure).toBe("quota");
				if (++background > 600) throw new Error("DYTEST budget never ends");
			}
		});
		expect(await observe(target("talk"))).toMatchObject({ complete: true });
	}, 60_000);
});

describe("who wrote a message", () => {
	const message = (labelIds: string[], from: string[], at = "5"): GmailMessageFacts => {
		const facts = decodeGmailMessage({
			id: `m${at}`,
			threadId: "t",
			labelIds,
			internalDate: at,
			payload: { headers: from.map((value) => ({ name: "From", value })) },
		});
		if (!facts) throw new Error("DYTEST message required");
		return facts;
	};
	const address = "owner@draftyak.example";

	it("is the owner only for sent mail from the account's own address", () => {
		expect(isGmailOutbound(message(["SENT"], [`Me <${address}>`]), address)).toBe(true);
		for (const [labelIds, from] of [
			[["INBOX"], [address]],
			[["SENT"], ["other@draftyak.example"]],
			[["SENT"], [address, address]],
			[["SENT"], [`${address}, other@mail.example`]],
			[["SENT"], []],
			[["SENT", "SCHEDULED"], [address]],
			[["SENT", "DRAFT"], [address]],
		] as [string[], string[]][])
			expect(isGmailOutbound(message(labelIds, from), address)).toBe(false);
	});

	it("counts mail scheduled in Gmail as unknown and skips the owner's drafts", () => {
		const mine = message(["SENT"], [address], "9"),
			draft = message(["DRAFT"], [address], "8"),
			scheduled = message(["SCHEDULED"], [address], "7"),
			theirs = message(["INBOX"], ["a@mail.example"], "6");
		expect(newestGmailInbound([mine, draft], address)).toBeNull();
		expect(newestGmailInbound([mine, draft, theirs], address)).toBe("6");
		expect(newestGmailInbound([scheduled, mine, draft, theirs], address)).toBe("7");
	});
});

describe("the check fifteen minutes ahead", () => {
	it("refreshes the sign-in, reads the account and reports Gmail's time", async () => {
		let refreshed = 0;
		f = await gmailFixture({
			expiresInMs: 20 * 60_000,
			refresh: async (value) => {
				refreshed++;
				if (value.kind !== "gmail-oauth") throw new Error("DYTEST credential kind");
				return { ...value, expiresAt: Date.now() + 3_600_000 };
			},
		});
		expect(await preflight()).toMatchObject({ ok: true, date: { dateMs: f.time.wall } });
		expect(refreshed).toBe(1);
		expect(f.wire).toHaveLength(1);
	});

	it.each([
		["a refused sign-in", 401, {}, "auth"],
		["a rate limit", 429, {}, "quota"],
		["an unavailable Gmail", 503, {}, "unavailable"],
		["an answer the hub can't read", 200, {}, "probe"],
		["an answer without a time", 200, { date: "" }, "clock"],
	] as const)("names %s", async (_name, status, headers, failure) => {
		f = await gmailFixture();
		f.intercept = (_request, response) => {
			response.writeHead(status, headers);
			response.end(failure === "clock" ? JSON.stringify({ emailAddress: OWNER }) : "{}");
			return true;
		};
		expect(await preflight()).toEqual({ ok: false, failure });
	});

	it("warns before the daily limit or an ended sign-in stops the send", async () => {
		f = await gmailFixture();
		expect(await preflight({ dailyLimitReached: () => true })).toEqual({
			ok: false,
			failure: "quota",
		});
		expect(await preflight({ accounts: { address: () => "else@draftyak.example" } })).toEqual({
			ok: false,
			failure: "probe",
		});
		f.wire.length = 0;
		for (const change of [
			{ signInDeadline: () => ({ invalidAt: 1, deleteAt: 2 }) },
			{ accounts: { address: () => undefined } },
		])
			expect(await preflight(change)).toEqual({ ok: false, failure: "auth" });
		expect(f.wire).toEqual([]);
	});
});

describe("the stored account", () => {
	it("gives its mode and address only while it is an active mailbox", async () => {
		const p = await proposals();
		try {
			const { account } = p.candidate(),
				chat = p.candidate({ channel: "chat" }).account,
				facts = createGmailAccountFacts({
					store: p.native.store,
					accounts: p.accounts,
					ownerUserId: account.userId,
				});
			expect(facts.mode(account.id)).toBe("full");
			expect(facts.address(account.id)).toBe("dytest-owner@example.invalid");
			p.replaceAccount(account.id, (value) => ({ ...value, mode: "read_only" }) as never);
			expect(facts.mode(account.id)).toBe("read_only");
			for (const id of [chat.id, newId(), "x"]) {
				expect(facts.mode(id)).toBe("unavailable");
				expect(facts.address(id)).toBeUndefined();
			}
			const other = createGmailAccountFacts({
				store: p.native.store,
				accounts: p.accounts,
				ownerUserId: newId(),
			});
			expect(other.mode(account.id)).toBe("unavailable");
		} finally {
			await p.close();
		}
	});
});
