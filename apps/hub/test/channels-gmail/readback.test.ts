import { afterEach, describe, expect, it } from "vitest";
import {
	decodeGmailMessage,
	decodeGmailProfile,
	decodeGmailSearchPage,
	decodeGmailThread,
	gmailAddressList,
	gmailSentReference,
	isGmailSentMail,
} from "../../src/channels/gmail/readback.ts";
import {
	type GmailReadOptions,
	type GmailReadRequest,
	type GmailReadResult,
	planGmailRead,
} from "../../src/channels/gmail/readback-http.ts";
import { newId } from "../../src/kernel/ids.ts";
import { sampleOfRead } from "../../src/outbox/scheduler-rules.ts";
import { canonicalChannelUrl } from "../../src/plugins/broker/channel/canonical.ts";
import { classifyChannelRequest } from "../../src/plugins/broker/channel/profiles.ts";
import { type GmailFixture, gmailFixture, OWNER } from "./send-fixture.ts";

const message = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
	id: "m1",
	threadId: "t1",
	labelIds: ["SENT"],
	internalDate: "1800000000000",
	payload: {
		headers: [
			{ name: "Message-ID", value: "<a@mail.example>" },
			{ name: "Subject", value: "Hi" },
		],
	},
	...change,
});
const text = (value: string, change: Record<string, unknown> = {}) => ({
	mimeType: "text/plain",
	filename: "",
	body: { data: Buffer.from(value).toString("base64url") },
	...change,
});

describe("Gmail answers", () => {
	it("reads one complete message", () => {
		const facts = decodeGmailMessage(message());
		expect(facts).toMatchObject({ id: "m1", threadId: "t1", labelIds: ["SENT"] });
		expect(facts?.header("message-id")).toEqual(["<a@mail.example>"]);
		expect(facts?.header("Cc")).toEqual([]);
		expect(facts && gmailSentReference(facts)).toEqual({
			providerId: "m1",
			threadId: "t1",
			labelIds: ["SENT"],
			messageId: "<a@mail.example>",
			internalDate: 1_800_000_000_000,
		});
	});

	it.each([
		["nothing", null],
		["a list", [message()]],
		["no id", message({ id: undefined })],
		["an id with a space", message({ id: "a b" })],
		["no thread", message({ threadId: 7 })],
		["a repeated label", message({ labelIds: ["SENT", "SENT"] })],
		["too many labels", message({ labelIds: Array.from({ length: 129 }, (_, i) => `L${i}`) })],
		["a label that is no text", message({ labelIds: [1] })],
		["a numeric date", message({ internalDate: 1_800_000_000_000 })],
		["a signed date", message({ internalDate: "-1" })],
		["a date with zeros in front", message({ internalDate: "0018" })],
		["a payload that is no object", message({ payload: "x" })],
		["a header without a value", message({ payload: { headers: [{ name: "To" }] } })],
	])("reads nothing from an answer with %s", (_name, json) => {
		expect(decodeGmailMessage(json)).toBeUndefined();
	});

	it("takes only sent mail with one Message-ID for a sent message", () => {
		const reference = (change: Record<string, unknown>) => {
			const facts = decodeGmailMessage(message(change));
			if (!facts) throw new Error("DYTEST message required");
			return gmailSentReference(facts);
		};
		for (const labelIds of [[], ["INBOX"], ["SENT", "DRAFT"], ["SENT", "SCHEDULED"], undefined])
			expect(reference({ labelIds })).toBeUndefined();
		const id = { name: "Message-ID", value: "<a@mail.example>" };
		for (const headers of [[], [id, id], [{ ...id, value: "<a@b>\r\nX: 1" }]])
			expect(reference({ payload: { headers } })).toBeUndefined();
		expect(isGmailSentMail(["INBOX", "SENT"])).toBe(true);
	});

	it("reads the first text part that is not a file", () => {
		const read = (payload: unknown) => decodeGmailMessage(message({ payload }))?.text();
		expect(read(text("Grüße"))).toBe("Grüße");
		expect(
			read({
				mimeType: "multipart/mixed",
				parts: [
					text("a file", { filename: "notes.txt" }),
					{ mimeType: "multipart/alternative", parts: [text("the text"), text("later")] },
				],
			}),
		).toBe("the text");
		expect(read({ mimeType: "text/html", body: { data: "eA" } })).toBeUndefined();
		expect(read({ mimeType: "text/plain", body: { data: "%%" } })).toBeUndefined();
		expect(read({ mimeType: "text/plain", body: { data: "_w" } })).toBeUndefined();
		const nested = (depth: number): unknown =>
			depth === 0 ? text("deep") : { mimeType: "multipart/mixed", parts: [nested(depth - 1)] };
		expect(read(nested(3))).toBe("deep");
		expect(read(nested(4))).toBeUndefined();
	});

	it("reads a thread only as a whole", () => {
		const thread = (messages: unknown, id = "t1") => decodeGmailThread({ id, messages }, "t1");
		expect(thread([message(), message({ id: "m2" })])).toHaveLength(2);
		for (const [messages, id] of [
			[[message()], "t2"],
			[[], "t1"],
			[undefined, "t1"],
			[[message(), message()], "t1"],
			[[message(), message({ id: "m2", threadId: "t2" })], "t1"],
			[[message(), { id: "m2" }], "t1"],
		] as const)
			expect(thread(messages, id)).toBeUndefined();
	});

	it("reads search pages and the profile", () => {
		expect(decodeGmailSearchPage({})).toEqual({ rows: [], nextPageToken: null });
		expect(
			decodeGmailSearchPage({ messages: [{ id: "a", threadId: "b" }], nextPageToken: "n" }),
		).toEqual({ rows: [{ id: "a", threadId: "b" }], nextPageToken: "n" });
		for (const json of [
			null,
			{ messages: "x" },
			{ messages: [{ id: "a" }] },
			{ messages: [], nextPageToken: "" },
			{ messages: Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, threadId: "t" })) },
		])
			expect(decodeGmailSearchPage(json)).toBeUndefined();
		expect(decodeGmailProfile({ emailAddress: "Owner@DraftYak.Example" })).toBe(
			"Owner@draftyak.example",
		);
		expect(decodeGmailProfile({ emailAddress: "nobody" })).toBeUndefined();
		expect(decodeGmailProfile([])).toBeUndefined();
	});

	it("reads plain address lists and refuses to guess", () => {
		expect(gmailAddressList("a@x.example, B <b@Y.example>,<c@z.example>")).toEqual([
			"a@x.example",
			"b@y.example",
			"c@z.example",
		]);
		expect(gmailAddressList('"Doe, Jane <x@y.example>" <jane@x.example>')).toEqual([
			"jane@x.example",
		]);
		expect(gmailAddressList(" ")).toEqual([]);
		for (const value of [
			"a@x.example,",
			"a@x.example <b@x.example",
			"Team: a@x.example, b@x.example;",
			"a@x.example (note)",
			'"open <a@x.example>',
			"<a@x.example> trailing",
			"<a@x.example> <b@x.example>",
			"nobody",
			`${"a".repeat(65_536)}@x.example`,
		])
			expect(gmailAddressList(value)).toBeUndefined();
	});
});

describe("Gmail reads", () => {
	let f: GmailFixture;
	afterEach(() => f?.close());
	const read = (
		request: GmailReadRequest,
		options: Partial<GmailReadOptions> = {},
		signal: AbortSignal = new AbortController().signal,
	): Promise<GmailReadResult> =>
		f.online(() => f.reader.read(f.accountId, request, signal, { purpose: "claim", ...options }));
	const profile = { kind: "profile" } as const;

	it("asks only for reads the Gmail profile allows", () => {
		for (const request of [
			profile,
			{ kind: "message", id: "a1", format: "metadata" },
			{ kind: "message", id: "a1", format: "full" },
			{ kind: "thread", id: "a1" },
			{ kind: "search", query: "in:sent after:1", pageToken: "n" },
		] as const) {
			const url = canonicalChannelUrl(`https://gmail.googleapis.com${planGmailRead(request).path}`);
			if (!url) throw new Error("DYTEST canonical address required");
			expect(url.segments.slice(0, 4)).toEqual(["gmail", "v1", "users", "me"]);
			expect(classifyChannelRequest("gmail-v1", "GET", url)).toMatchObject({ class: "read" });
		}
		for (const request of [
			{ kind: "message", id: "../x", format: "full" },
			{ kind: "message", id: "", format: "full" },
			{ kind: "thread", id: "a/b" },
			{ kind: "search", query: "" },
			{ kind: "search", query: "q", pageToken: "a b" },
		] as const)
			expect(() => planGmailRead(request)).toThrow("Gmail read unavailable");
	});

	it("reads with the account's own sign-in and binds Gmail's Date to the read", async () => {
		f = await gmailFixture();
		const readId = newId(),
			answer = await read(profile, { readId });
		if (!answer.ok) throw new Error("DYTEST answer required");
		expect(decodeGmailProfile(answer.json)).toBe(OWNER);
		expect(answer.date).toMatchObject({ readId, accountId: f.accountId, dateMs: f.time.wall });
		expect(sampleOfRead(answer.date, readId, f.time.mono)).toBe(true);
		expect(f.wire).toMatchObject([
			{ method: "GET", authorization: `Bearer ${f.token}`, body: Buffer.alloc(0) },
		]);
	});

	it.each([
		["a sign-in Gmail refuses", 401, "{}", {}, "auth"],
		["a missing permission", 403, "{}", {}, "auth"],
		["a missing message", 404, "{}", {}, "not_found"],
		["a refused request", 400, "{}", {}, "rejected"],
		["a server error", 503, "{}", {}, "unavailable"],
		["a redirect", 302, "", { location: "https://elsewhere.example/" }, "unavailable"],
		["a compressed answer", 200, "{}", { "content-encoding": "gzip" }, "unavailable"],
		["text that is no JSON", 200, "<html>", {}, "malformed"],
		["an answer with a doubled key", 200, '{"id":1,"id":2}', {}, "malformed"],
	] as const)("tells %s apart", async (_name, status, body, headers, failure) => {
		f = await gmailFixture();
		f.intercept = (_request, response) => {
			response.writeHead(status, headers);
			response.end(body);
			return true;
		};
		expect(await read({ kind: "message", id: "m1", format: "metadata" })).toEqual({
			ok: false,
			failure,
		});
		expect(f.wire).toHaveLength(1);
	});

	it("reports Gmail's rate limit with its end", async () => {
		f = await gmailFixture();
		f.fake.faults.add({ kind: "rate-limit", retryAfter: 30 });
		expect(await read(profile)).toEqual({
			ok: false,
			failure: "quota",
			retryAt: f.time.wall + 30_000,
		});
	});

	it("never passes on an answer that repeats the sign-in", async () => {
		f = await gmailFixture();
		f.intercept = (_request, response) => {
			response.end(JSON.stringify({ emailAddress: OWNER, note: f.token }));
			return true;
		};
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
	});

	it("reads no answer that is too large", async () => {
		f = await gmailFixture();
		f.intercept = (_request, response) => {
			response.end(JSON.stringify({ padding: "x".repeat(1_100_000) }));
			return true;
		};
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
	});

	it("ends at its deadline, on cancellation and when closed", async () => {
		f = await gmailFixture();
		const reached = Promise.withResolvers<void>();
		f.intercept = () => {
			reached.resolve();
			return true;
		};
		const slow = read(profile, { timeoutMs: 1_000 });
		await reached.promise;
		f.time.advance(1_000);
		expect(await slow).toEqual({ ok: false, failure: "unavailable" });
		const stop = new AbortController(),
			cancelled = read(profile, {}, stop.signal);
		stop.abort();
		expect(await cancelled).toEqual({ ok: false, failure: "unavailable" });
		f.reader.close();
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
	});

	it("needs a stored sign-in and starts no request without one", async () => {
		f = await gmailFixture();
		expect(
			await f.online(() =>
				f.reader.read(newId(), profile, new AbortController().signal, { purpose: "claim" }),
			),
		).toEqual({ ok: false, failure: "auth" });
		expect(f.wire).toEqual([]);
	});

	it("refreshes a sign-in that would end soon", async () => {
		let refreshed = 0;
		f = await gmailFixture({
			expiresInMs: 60_000,
			refresh: async (value) => {
				refreshed++;
				if (value.kind !== "gmail-oauth") throw new Error("DYTEST credential kind");
				return { ...value, expiresAt: Date.now() + 3_600_000 };
			},
		});
		expect((await read(profile)).ok).toBe(true);
		expect(refreshed).toBe(0);
		expect((await read(profile, { refreshAheadMs: 300_000 })).ok).toBe(true);
		expect(refreshed).toBe(1);
	});

	it("calls a failed refresh temporary while the sign-in is still stored", async () => {
		f = await gmailFixture({ expiresInMs: -1 });
		expect(await read(profile)).toMatchObject({ ok: false });
		expect(f.wire).toEqual([]);
	});
});
