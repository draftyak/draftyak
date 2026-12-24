import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createGmailReconciler,
	GMAIL_INDEX_DELAY_MS,
	GMAIL_RECONCILE_LIMIT_MS,
	GMAIL_RECONCILE_RETRY_MS,
	type GmailReconcileReport,
	type GmailReconciler,
} from "../../src/channels/gmail/reconcile.ts";
import type { GmailSettlement } from "../../src/channels/gmail/sent-evidence.ts";
import { type GmailFixture, gmailFixture, OWNER, type WireRequest } from "./send-fixture.ts";

let f: GmailFixture;
beforeEach(async () => {
	f = await gmailFixture();
});
afterEach(() => f.close());

const signal = (): AbortSignal => new AbortController().signal;
const reconciler = (options: { searchMessageId?: boolean } = {}): GmailReconciler =>
	createGmailReconciler({ reader: f.reader, sends: f.sends, clock: f.time, ...options });
const reconcile = (attemptId: string, within?: GmailSettlement): Promise<GmailReconcileReport> =>
	f.online(() => reconciler().reconcile(attemptId, signal(), within));
const asked = (method: string): WireRequest[] =>
	f.wire.filter((request) => request.method === method);
const searches = (): URLSearchParams[] =>
	asked("GET")
		.map(({ path }) => new URL(`https://gmail.googleapis.com${path}`))
		.filter(({ pathname }) => pathname.endsWith("/messages"))
		.map(({ searchParams }) => searchParams);
interface Mail {
	readonly to?: string;
	readonly cc?: string;
	readonly subject?: string;
	readonly text?: string;
	readonly messageId?: string;
	readonly parent?: string;
}
const raw = (mail: Mail = {}): Uint8Array =>
	Buffer.from(
		[
			`From: ${OWNER}`,
			`To: ${mail.to ?? "recipient@example.test"}`,
			...(mail.cc === undefined ? [] : [`Cc: ${mail.cc}`]),
			`Subject: ${mail.subject ?? "DYTEST subject"}`,
			`Message-ID: ${mail.messageId ?? "<other@mail.example>"}`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			mail.text ?? "DYTEST body\r\nDYTEST footer\r\n",
		].join("\r\n"),
	);
const replaceId = (): void =>
	f.fake.queueSend({ kind: "accept", messageId: "<replaced@mail.example>" });
/** A send that Gmail took and answered, but that could not be read back. */
async function unread(): Promise<string> {
	f.time.advance(f.pacing.waitMs(f.accountId));
	replaceId();
	const { attemptId } = await f.issue();
	f.intercept = (request, _response, socket) => {
		if (request.method === "POST") return false;
		socket.destroy();
		return true;
	};
	const sent = await f.online(() => f.sender.send(attemptId, { retryAttempt: 0 }, signal()));
	f.intercept = undefined;
	expect(sent.state).toBe("UNKNOWN");
	return attemptId;
}
/** Neither before nor after the search delay is the attempt taken for sent, or sent again. */
async function provesNothing(attemptId: string): Promise<void> {
	expect(await reconcile(attemptId)).toMatchObject({ state: "UNKNOWN" });
	f.time.advance(GMAIL_INDEX_DELAY_MS);
	expect(await reconcile(attemptId)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
	expect(f.sends.read(attemptId)).toMatchObject({ state: "NEEDS_REAPPROVAL", sent: null });
	expect(asked("POST")).toHaveLength(1);
}

describe("an uncertain send found in sent mail", () => {
	it("is proved by its own Message-ID", async () => {
		const { attemptId } = await f.uncertain({}, true),
			report = await reconcile(attemptId);
		expect(report).toEqual({
			state: "SENT",
			reference: {
				providerId: "sent_1",
				threadId: "sent_1",
				labelIds: ["SENT"],
				messageId: f.sends.read(attemptId)?.evidence.messageId,
				internalDate: f.time.wall,
			},
		});
		expect(f.sends.read(attemptId)?.state).toBe("SENT");
		expect(await reconcile(attemptId)).toEqual(report);
		expect(asked("POST")).toHaveLength(1);
	});

	it("is recognised by recipients, subject and text after Gmail replaced the Message-ID", async () => {
		replaceId();
		const { attemptId } = await f.uncertain(
			{ to: ["B@example.test", "a@example.test"], cc: ["c@example.test"], text: "one\ntwo\n" },
			true,
		);
		f.fake.addMessage({ id: "other", raw: raw({ subject: "Lunch" }), labelIds: ["SENT"] });
		expect(await reconcile(attemptId)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_1", messageId: "<replaced@mail.example>" },
		});
	});

	it("is recognised in the thread it answered", async () => {
		f.fake.addMessage({
			id: "question",
			threadId: "talk",
			raw: raw({ messageId: "<question@mail.example>" }),
			internalDate: f.time.wall - 86_400_000,
		});
		replaceId();
		const { attemptId } = await f.uncertain(
			{
				threadId: "talk",
				inReplyTo: "<question@mail.example>",
				references: ["<question@mail.example>"],
			},
			true,
		);
		f.fake.addMessage({ id: "elsewhere", raw: raw(), labelIds: ["SENT"] });
		expect(await reconcile(attemptId)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_1", threadId: "talk" },
		});
	});

	it("is proved by the id Gmail answered with, also after a restart", async () => {
		const attemptId = await unread();
		await f.restart();
		f.wire.length = 0;
		expect(await reconcile(attemptId)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_1" },
		});
		expect(f.wire).toHaveLength(1);
	});

	it("can be searched by its Message-ID, which counts only for sent mail", async () => {
		const { attemptId } = await f.uncertain({}, true),
			find = () =>
				f.online(() => reconciler({ searchMessageId: true }).reconcile(attemptId, signal()));
		f.fake.setLabels("sent_1", ["INBOX"]);
		expect(await find()).toMatchObject({ state: "UNKNOWN" });
		f.fake.setLabels("sent_1", ["SENT"]);
		f.wire.length = 0;
		expect(await find()).toMatchObject({ state: "SENT", reference: { providerId: "sent_1" } });
		expect(searches().map((query) => query.get("q"))).toEqual([
			`rfc822msgid:${f.sends.read(attemptId)?.evidence.messageId.slice(1, -1)}`,
		]);
	});

	it("is found although another message in sent mail can't be read", async () => {
		f.fake.addMessage({ id: "gone", raw: raw(), labelIds: ["SENT"] });
		const { attemptId } = await f.uncertain({}, true);
		f.intercept = (request, response) => {
			if (!request.path.includes("/messages/gone")) return false;
			response.statusCode = 404;
			response.end("{}");
			return true;
		};
		expect(await reconcile(attemptId)).toMatchObject({ state: "SENT" });
	});
});

describe("mail that proves nothing", () => {
	const minute = 60_000;
	it.each<[string, Mail, { labelIds?: string[]; minutes?: number; threadId?: string }]>([
		["other text", { text: "DYTEST body\r\nanother footer\r\n" }, {}],
		["another recipient", { to: "other@example.test" }, {}],
		["one more recipient", { to: "recipient@example.test, other@example.test" }, {}],
		["a copy recipient", { cc: "other@example.test" }, {}],
		["another subject", { subject: "Re: DYTEST subject" }, {}],
		["recipients the hub can't read", { to: "Team: recipient@example.test;" }, {}],
		["a date before the attempt", {}, { minutes: -3 }],
		["a date long after the attempt", {}, { minutes: 3 }],
		["a draft label", {}, { labelIds: ["SENT", "DRAFT"] }],
		["a label for mail scheduled in Gmail", {}, { labelIds: ["SENT", "SCHEDULED"] }],
		["an older thread around it", {}, { threadId: "old" }],
	])("includes a copy with %s", async (_name, mail, { labelIds, minutes = 0, threadId }) => {
		f.fake.addMessage({
			id: "older",
			threadId: "old",
			raw: raw({ subject: "Old" }),
			internalDate: f.time.wall - 60 * minute,
		});
		const { attemptId } = await f.uncertain();
		f.fake.addMessage({
			id: "copy",
			...(threadId === undefined ? {} : { threadId }),
			raw: raw(mail),
			labelIds: labelIds ?? ["SENT"],
			internalDate: f.time.wall + minutes * minute,
		});
		await provesNothing(attemptId);
	});

	it("includes a copy outside the thread the send answered", async () => {
		f.fake.addMessage({
			id: "question",
			threadId: "talk",
			raw: raw({ messageId: "<question@mail.example>" }),
			internalDate: f.time.wall - 60 * minute,
		});
		const { attemptId } = await f.uncertain({
			threadId: "talk",
			inReplyTo: "<question@mail.example>",
			references: ["<question@mail.example>"],
		});
		f.fake.addMessage({ id: "copy", raw: raw(), labelIds: ["SENT"] });
		await provesNothing(attemptId);
	});

	it("includes an older copy in the thread that the search lists anyway", async () => {
		f.fake.addMessage({
			id: "question",
			threadId: "talk",
			raw: raw({ messageId: "<question@mail.example>" }),
			internalDate: f.time.wall - 60 * minute,
		});
		f.fake.addMessage({
			id: "copy",
			threadId: "talk",
			raw: raw(),
			labelIds: ["SENT"],
			internalDate: f.time.wall - 3 * minute,
		});
		const { attemptId } = await f.uncertain({
			threadId: "talk",
			inReplyTo: "<question@mail.example>",
			references: ["<question@mail.example>"],
		});
		f.intercept = (request, response) => {
			if (!request.path.includes("/messages?")) return false;
			response.end('{"messages":[{"id":"copy","threadId":"talk"}]}');
			return true;
		};
		await provesNothing(attemptId);
	});

	it("includes two equal copies", async () => {
		const { attemptId } = await f.uncertain();
		for (const id of ["one", "two"])
			f.fake.addMessage({
				id,
				raw: raw({ messageId: `<${id}@mail.example>` }),
				labelIds: ["SENT"],
			});
		await provesNothing(attemptId);
	});

	it("includes a mailbox that could be read only in part", async () => {
		const { attemptId } = await f.uncertain();
		f.fake.addMessage({ id: "copy", raw: raw(), labelIds: ["SENT"] });
		f.intercept = (request, response) => {
			if (!request.path.includes("/messages?")) return false;
			response.end('{"messages":[{"id":"copy","threadId":"copy"}],"nextPageToken":"more"}');
			return true;
		};
		await provesNothing(attemptId);
		expect(searches()).toHaveLength(10);
		expect(searches()[4]?.get("pageToken")).toBe("more");
	});

	it.each([
		["a list that is none", "/messages?", '{"messages":"x"}'],
		[
			"another message than asked for",
			"/messages/copy",
			'{"id":"x","threadId":"x","internalDate":"1"}',
		],
		["text that is no JSON", "/messages/copy", "<html>"],
	])("includes %s", async (_name, path, body) => {
		const { attemptId } = await f.uncertain();
		f.fake.addMessage({ id: "copy", raw: raw(), labelIds: ["SENT"] });
		f.intercept = (request, response) => {
			if (!request.path.includes(path)) return false;
			response.end(body);
			return true;
		};
		await provesNothing(attemptId);
	});

	it("never lets one message prove two equal sends", async () => {
		const arrived = await f.uncertain({}, true),
			lost = await f.uncertain();
		expect(await reconcile(lost.attemptId)).toMatchObject({ state: "UNKNOWN" });
		expect(await reconcile(arrived.attemptId)).toMatchObject({ state: "SENT" });
		f.time.advance(GMAIL_INDEX_DELAY_MS);
		expect(await reconcile(lost.attemptId)).toEqual({
			state: "NEEDS_REAPPROVAL",
			reason: "not_found",
		});
		expect(f.sends.verified(f.accountId, "sent_1")?.attemptId).toBe(arrived.attemptId);
	});

	it("includes Gmail's answer to an equal send", async () => {
		const lost = await f.uncertain(),
			answered = await unread();
		expect(await reconcile(lost.attemptId)).toMatchObject({ state: "UNKNOWN" });
		f.time.advance(GMAIL_INDEX_DELAY_MS);
		expect(await reconcile(lost.attemptId)).toEqual({
			state: "NEEDS_REAPPROVAL",
			reason: "not_found",
		});
		expect(await reconcile(answered)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_1" },
		});
	});

	it("never hides an equal send's own copy", async () => {
		replaceId();
		const arrived = await f.uncertain({}, true),
			answered = await unread();
		expect(await reconcile(arrived.attemptId)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_1" },
		});
		expect(await reconcile(answered)).toMatchObject({
			state: "SENT",
			reference: { providerId: "sent_2" },
		});
	});

	it("includes an answer that already proves another send", async () => {
		const other = await f.uncertain(),
			answered = await unread(),
			early = f.sends.openUncertain(other.attemptId);
		if (!early) throw new Error("DYTEST uncertain attempt required");
		// As if this check had ended just before the answer arrived.
		f.sends.settleSent(
			early.handle,
			{
				providerId: "sent_1",
				threadId: "sent_1",
				labelIds: ["SENT"],
				messageId: "<replaced@mail.example>",
				internalDate: f.time.wall,
			},
			"reconcile",
		);
		expect(await reconcile(answered)).toMatchObject({ state: "UNKNOWN" });
		f.time.advance(GMAIL_INDEX_DELAY_MS);
		expect(await reconcile(answered)).toEqual({ state: "NEEDS_REAPPROVAL", reason: "not_found" });
	});
});

describe("waiting for Gmail", () => {
	it("asks for approval only once a send could have shown up", async () => {
		const { attemptId } = await f.uncertain(),
			started = f.time.wall;
		expect(await reconcile(attemptId)).toEqual({
			state: "UNKNOWN",
			retryAt: started + GMAIL_INDEX_DELAY_MS,
		});
		f.time.advance(GMAIL_INDEX_DELAY_MS - 1);
		expect(await reconcile(attemptId)).toEqual({
			state: "UNKNOWN",
			retryAt: f.time.wall + GMAIL_RECONCILE_RETRY_MS,
		});
		f.time.advance(1);
		expect((await reconcile(attemptId)).state).toBe("NEEDS_REAPPROVAL");
		expect(asked("POST")).toHaveLength(1);
	});

	it("keeps an unreadable mailbox uncertain and gives up after a day", async () => {
		const { attemptId } = await f.uncertain({}, true);
		f.intercept = (_request, response) => {
			response.statusCode = 503;
			response.end("{}");
			return true;
		};
		f.time.advance(GMAIL_INDEX_DELAY_MS);
		expect(await reconcile(attemptId)).toEqual({
			state: "UNKNOWN",
			retryAt: f.time.wall + GMAIL_RECONCILE_RETRY_MS,
		});
		f.time.advance(GMAIL_RECONCILE_LIMIT_MS);
		expect((await reconcile(attemptId)).state).toBe("NEEDS_REAPPROVAL");
		expect(asked("POST")).toHaveLength(1);
	});

	it("comes back when Gmail's rate limit has ended", async () => {
		const { attemptId } = await f.uncertain({}, true);
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 300 });
		expect(await reconcile(attemptId)).toEqual({
			state: "UNKNOWN",
			retryAt: f.time.wall + 300_000,
		});
		f.time.advance(300_000);
		expect((await reconcile(attemptId)).state).toBe("SENT");
	});

	it("checks every uncertain send when it is due and not before", async () => {
		const found = await f.uncertain({}, true),
			missing = await f.uncertain({ subject: "Never arrived" }),
			started = f.time.wall,
			checks = reconciler(),
			check = () => f.online(() => checks.check(signal()));
		f.wire.length = 0;
		expect(await check()).toBe(started + GMAIL_INDEX_DELAY_MS);
		expect(f.sends.read(found.attemptId)?.state).toBe("SENT");
		const read = f.wire.length;
		expect(await check()).toBe(started + GMAIL_INDEX_DELAY_MS);
		expect(f.wire).toHaveLength(read);
		f.time.advance(GMAIL_INDEX_DELAY_MS);
		expect(await check()).toBeNull();
		expect(f.sends.read(missing.attemptId)?.state).toBe("NEEDS_REAPPROVAL");
		expect(asked("POST")).toEqual([]);
	});
});

describe("two checks of one send", () => {
	it("settle it once and report the same end", async () => {
		const { attemptId } = await f.uncertain({}, true);
		let settled = 0;
		const [one, two] = await Promise.all([
			reconcile(attemptId, () => settled++),
			reconcile(attemptId, () => settled++),
		]);
		expect(one).toEqual(two);
		expect(one?.state).toBe("SENT");
		expect(settled).toBe(1);
	});

	it("leave the attempt alone when one of them took too long", async () => {
		const { attemptId } = await f.uncertain({}, true);
		for (let index = 0; index < 30; index++)
			f.fake.addMessage({
				id: `m${index}`,
				raw: raw({ subject: `Mail ${index}`, messageId: `<m${index}@mail.example>` }),
				labelIds: ["SENT"],
			});
		f.fake.setLabels("sent_1", ["INBOX"]);
		f.intercept = (request) => {
			f.time.advance(11_000);
			if (request.path.includes("/messages/m29")) f.fake.setLabels("sent_1", ["SENT"]);
			return false;
		};
		expect(await reconcile(attemptId)).toMatchObject({ state: "UNKNOWN" });
		expect(f.sends.read(attemptId)?.state).toBe("UNKNOWN");
		f.intercept = undefined;
		expect(await reconcile(attemptId)).toMatchObject({ state: "SENT" });
	});

	it("change nothing when the item's own update fails", async () => {
		const { attemptId } = await f.uncertain({}, true);
		const report = await reconcile(attemptId, (_tx, send) => {
			expect(send).toMatchObject({ attemptId, state: "SENT", sent: { providerId: "sent_1" } });
			throw new Error("DYTEST item update failed");
		});
		expect(report.state).toBe("UNKNOWN");
		expect(f.sends.read(attemptId)).toMatchObject({ state: "UNKNOWN", sent: null });
	});
});
