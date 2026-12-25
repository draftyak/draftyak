import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	decodeGmailMessage,
	decodeGmailSearchPage,
	decodeGmailThread,
	gmailAddressList,
} from "../../src/channels/gmail/readback.ts";
import {
	type GmailReader,
	type GmailReadOptions,
	type GmailReadRequest,
	type GmailReadResult,
	planGmailRead,
} from "../../src/channels/gmail/readback-http.ts";
import { CredentialRefreshError } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HUB_DRAIN_MS } from "../../src/lifecycle/state.ts";
import { MAX_GMAIL_RECEIPT_METADATA_BYTES } from "../../src/outbox/gmail-receipt.ts";
import { isGmailSentMail } from "../../src/outbox/gmail-send-data.ts";
import { sampleOfRead } from "../../src/outbox/scheduler-rules.ts";
import { canonicalChannelUrl } from "../../src/plugins/broker/channel/canonical.ts";
import { classifyChannelRequest } from "../../src/plugins/broker/channel/profiles.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "../outbox/claim-fixture.ts";
import type { GmailHub as Gmail } from "./send-fixture.ts";

requireLoopbackNetworkGuard();
const { answer, GmailHub, OWNER } = await import("./send-fixture.ts");
const { renewToken } = await import("../outbox/claim-port-fixture.ts");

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
	body: { size: Buffer.byteLength(value), data: Buffer.from(value).toString("base64url") },
	...change,
});
const decode = (json: unknown) => decodeGmailMessage(json, "m1");

describe("Gmail answers", () => {
	it("reads one complete message", () => {
		const facts = decode(message());
		expect(facts).toMatchObject({
			id: "m1",
			threadId: "t1",
			labelIds: ["SENT"],
			internalDate: "1800000000000",
		});
		expect(facts?.header("message-id")).toEqual(["<a@mail.example>"]);
		expect(facts?.header("Cc")).toEqual([]);
	});

	it.each([
		["nothing", null],
		["a list", [message()]],
		["no id", message({ id: undefined })],
		["an id with a space", message({ id: "a b" })],
		["the id of another message", message({ id: "m2" })],
		["no thread", message({ threadId: 7 })],
		["a repeated label", message({ labelIds: ["SENT", "SENT"] })],
		["too many labels", message({ labelIds: Array.from({ length: 257 }, (_, i) => `L${i}`) })],
		["a label that is no text", message({ labelIds: [1] })],
		["a numeric date", message({ internalDate: 1_800_000_000_000 })],
		["a signed date", message({ internalDate: "-1" })],
		["a date with zeros in front", message({ internalDate: "0018" })],
		["a payload that is no object", message({ payload: "x" })],
		["a header without a value", message({ payload: { headers: [{ name: "To" }] } })],
	])("reads nothing from an answer with %s", (_name, json) => {
		expect(decode(json)).toBeUndefined();
	});

	it("takes only mail that Gmail has sent for sent mail", () => {
		for (const labelIds of [[], ["INBOX"], ["SENT", "DRAFT"], ["SENT", "SCHEDULED"]])
			expect(isGmailSentMail(labelIds)).toBe(false);
		expect(isGmailSentMail(["INBOX", "SENT"])).toBe(true);
	});

	it("reads the first text that isn't a file, and the name and size of every file", () => {
		const read = (payload: unknown) => decode(message({ payload }))?.content(),
			file = (filename: string, size: unknown) => ({
				mimeType: "application/pdf",
				filename,
				body: { attachmentId: "a", size },
			});
		expect(read(text("Grüße"))).toEqual({ text: "Grüße", files: [] });
		expect(
			read({
				mimeType: "multipart/mixed",
				body: { size: 0 },
				parts: [
					text("a file", { filename: "notes.txt" }),
					{ mimeType: "multipart/alternative", parts: [text("the text"), text("later")] },
					file("plan.pdf", 70_000),
				],
			}),
		).toEqual({
			text: "the text",
			files: [
				{ filename: "notes.txt", size: 6 },
				{ filename: "plan.pdf", size: 70_000 },
			],
		});
		expect(read(text("", { body: { size: 0 } }))).toEqual({ text: "", files: [] });
		for (const payload of [
			{ mimeType: "text/html", body: { data: "eA" } },
			text("x", { body: { size: 1, data: "%%" } }),
			text("x", { body: { size: 1, data: "_w" } }),
			// Gmail leaves a large text out of its answer, and a deeper part than the hub asked for.
			text("x", { body: { size: 70_000, attachmentId: "a" } }),
			text("x", { body: undefined }),
			{ mimeType: "multipart/mixed", parts: [text("x"), { mimeType: "multipart/related" }] },
			{ mimeType: "multipart/mixed", parts: [text("x"), file("plan.pdf", "7")] },
		])
			expect(read(payload), JSON.stringify(payload)).toBeUndefined();
		const nested = (depth: number): unknown =>
			depth === 0 ? text("deep") : { mimeType: "multipart/mixed", parts: [nested(depth - 1)] };
		expect(read(nested(3))?.text).toBe("deep");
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

	it("reads a page of a search", () => {
		expect(decodeGmailSearchPage({})).toEqual({ ids: [], nextPageToken: undefined });
		expect(
			decodeGmailSearchPage({ messages: [{ id: "a", threadId: "b" }], nextPageToken: "n" }),
		).toEqual({ ids: ["a"], nextPageToken: "n" });
		for (const json of [
			null,
			{ messages: "x" },
			{ messages: [{ threadId: "a" }] },
			{ messages: [{ id: "a" }, { id: "a" }] },
			{ messages: [], nextPageToken: "" },
			{ messages: Array.from({ length: 101 }, (_, i) => ({ id: `m${i}`, threadId: "t" })) },
		])
			expect(decodeGmailSearchPage(json)).toBeUndefined();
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
	const profile = { kind: "profile" } as const;
	let gmail: Gmail, item: ApprovedItem, reader: GmailReader;
	beforeAll(async () => {
		gmail = await GmailHub.open();
		item = await gmail.approve();
	});
	afterAll(async () => {
		await gmail.close();
	});
	beforeEach(() => {
		gmail.wire.length = 0;
		gmail.intercept = undefined;
		reader = gmail.reader();
	});
	const read = (
		request: GmailReadRequest,
		options: Partial<GmailReadOptions> = {},
		signal: AbortSignal = new AbortController().signal,
		accountId: string = item.binding.accountId,
	): Promise<GmailReadResult> =>
		gmail.online(() => reader.read(accountId, request, signal, { lane: "claim", ...options }));

	it("asks only for what the Gmail profile allows as a read", () => {
		for (const request of [
			profile,
			{ kind: "metadata", id: "a1" },
			{ kind: "content", id: "a1" },
			{ kind: "thread", id: "a1" },
			{ kind: "search", query: "in:sent after:1 before:2", pageToken: "n" },
		] as const) {
			const url = canonicalChannelUrl(`https://gmail.googleapis.com${planGmailRead(request).path}`);
			if (!url) throw new Error("DYTEST canonical address required");
			expect(url.segments.slice(0, 4)).toEqual(["gmail", "v1", "users", "me"]);
			expect(classifyChannelRequest("gmail-v1", "GET", url)).toMatchObject({ class: "read" });
		}
	});

	it("searches the bin and spam too", async () => {
		gmail.fake.addMessage({
			id: "binned",
			labelIds: ["SENT", "TRASH"],
			raw: Buffer.from("Message-ID: <binned@mail.example>\r\n\r\nDYTEST"),
		});
		for (const query of ["rfc822msgid:binned@mail.example", "in:sent after:1 before:9999999999"])
			expect(await read({ kind: "search", query })).toMatchObject({
				json: { messages: [{ id: "binned" }] },
			});
	});

	it("reads with the account's own sign-in and binds Gmail's Date to the read", async () => {
		const readId = newId(),
			{ wall, mono } = gmail.hub.clock,
			{ accountId } = item.binding,
			result = await read(profile, { readId });
		if (!result.ok) throw new Error("DYTEST answer required");
		expect(result.json).toEqual({ emailAddress: OWNER });
		expect(result.date).toMatchObject({
			readId,
			accountId,
			dateMs: Math.floor(wall / 1_000) * 1_000,
		});
		expect(result.date && sampleOfRead(result.date, readId, mono)).toBe(true);
		expect(gmail.wire).toMatchObject([{ method: "GET", path: "/profile", body: Buffer.alloc(0) }]);
	});

	it.each([
		["a sign-in that Gmail refuses", 401, "{}", {}, "auth"],
		["a missing permission", 403, "{}", {}, "auth"],
		["a missing message", 404, "{}", {}, "not_found"],
		["a refused request", 400, "{}", {}, "rejected"],
		["a timeout", 408, "{}", {}, "unavailable"],
		["a conflict", 409, "{}", {}, "unavailable"],
		["a cancelled request", 499, "{}", {}, "unavailable"],
		["a server error", 503, "{}", {}, "unavailable"],
		["a redirect", 302, "", { location: "https://elsewhere.example/" }, "unavailable"],
		["a compressed answer", 200, "{}", { "content-encoding": "gzip" }, "unavailable"],
		["text that is no JSON", 200, "<html>", {}, "malformed"],
		["an answer with a doubled key", 200, '{"id":1,"id":2}', {}, "malformed"],
	] as const)("tells %s apart", async (_name, status, body, headers, failure) => {
		gmail.intercept = (_request, response) => {
			response.writeHead(status, headers);
			response.end(body);
			return true;
		};
		expect(await read({ kind: "metadata", id: "m1" })).toEqual({ ok: false, failure });
		expect(gmail.wire).toHaveLength(1);
	});

	it("reports Gmail's rate limit with its end", async () => {
		gmail.intercept = (_request, response) => {
			response.setHeader("retry-after", "30");
			return answer(response, 429);
		};
		expect(await read(profile)).toEqual({
			ok: false,
			failure: "quota",
			retryAt: gmail.hub.clock.wall + 30_000,
		});
	});

	it("never passes on an answer that repeats the sign-in", async () => {
		gmail.intercept = (_request, response) =>
			answer(response, 200, { emailAddress: OWNER, note: "DYTEST-token" });
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
	});

	it("reads no answer that is too large", async () => {
		gmail.intercept = (_request, response) =>
			answer(response, 200, { padding: "x".repeat(MAX_GMAIL_RECEIPT_METADATA_BYTES) });
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
	});

	it("ends at its deadline, on cancellation and when it is drained", async () => {
		const open = (signal?: AbortSignal) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			gmail.intercept = (_request, _response, socket) => {
				resolve();
				return gmail.hold(socket);
			};
			return { reached: promise, result: read(profile, { timeoutMs: 1_000 }, signal) };
		};
		const slow = open();
		await slow.reached;
		gmail.hub.clock.advance(1_000);
		expect(await slow.result).toEqual({ ok: false, failure: "unavailable" });
		const stop = new AbortController(),
			cancelled = open(stop.signal);
		await cancelled.reached;
		stop.abort();
		expect(await cancelled.result).toEqual({ ok: false, failure: "unavailable" });
		const last = open();
		await last.reached;
		await reader.drain();
		expect(await last.result).toEqual({ ok: false, failure: "unavailable" });
		gmail.wire.length = 0;
		expect(await read(profile)).toEqual({ ok: false, failure: "unavailable" });
		expect(gmail.wire).toEqual([]);
	});

	it("never lets a waiting send wait for units, and lets the others wait for theirs", async () => {
		const { clock } = gmail.hub,
			free = clock.mono + 40_000,
			asked: unknown[] = [];
		reader = gmail.reader({
			reserve(accountId, lane, units) {
				asked.push([accountId, lane, units]);
				return clock.mono >= free ? {} : undefined;
			},
			waitMs: () => free - clock.mono,
		});
		// A check that a send waits for says at once when there will be room.
		expect(await read({ kind: "thread", id: "t1" })).toEqual({
			ok: false,
			failure: "quota",
			retryAt: clock.wall + 40_000,
		});
		let done = false;
		const waiting = read(profile, { lane: "background" }).finally(() => {
			done = true;
		});
		await gmail.pass(39_000);
		expect(done).toBe(false);
		expect(gmail.wire).toEqual([]);
		await gmail.pass(2_000);
		expect(await waiting).toMatchObject({ ok: true });
		const { accountId } = item.binding;
		expect(asked[0]).toEqual([accountId, "claim", 40]);
		expect(asked.at(-1)).toEqual([accountId, "background", 1]);
	});

	it("needs a stored sign-in and starts no request without one", async () => {
		expect(await read(profile, {}, undefined, newId())).toEqual({ ok: false, failure: "auth" });
		expect(gmail.wire).toEqual([]);
	});

	it("refreshes a sign-in that would end soon", async () => {
		let refreshed = 0;
		renewToken(gmail.hub.port, item, 60_000);
		gmail.google.refresh = async (value) => {
			refreshed++;
			return { ...value, expiresAt: Date.now() + 3_600_000 } as typeof value;
		};
		expect((await read(profile)).ok).toBe(true);
		expect(refreshed).toBe(0);
		expect((await read(profile, { refreshAheadMs: 300_000 })).ok).toBe(true);
		expect(refreshed).toBe(1);
	});

	it("never cuts a renewal that has begun, and waits for it when it is drained", async () => {
		const other = await gmail.approve(),
			begun = Promise.withResolvers<AbortSignal>(),
			google = Promise.withResolvers<void>();
		renewToken(gmail.hub.port, other, 60_000);
		const { saves } = gmail.signIn(other);
		gmail.google.refresh = async (value, { signal }) => {
			begun.resolve(signal);
			await google.promise;
			return { ...value, expiresAt: Date.now() + 3_600_000 } as typeof value;
		};
		const result = read(profile, { refreshAheadMs: 300_000 }, undefined, other.binding.accountId),
			exchange = await begun.promise;
		let drained = false;
		const draining = reader.drain().then(() => {
			drained = true;
		});
		// The read itself ends at once.
		expect(await result).toEqual({ ok: false, failure: "unavailable" });
		await gmail.pass(2_000);
		expect(drained).toBe(false);
		expect(exchange.aborted).toBe(false);
		expect(gmail.signIn(other)).toEqual({ status: "active", saves });
		google.resolve();
		await draining;
		expect(gmail.signIn(other)).toEqual({ status: "active", saves: saves + 1 });
		// Nobody waits for the answer any more, so nothing is asked with the new token.
		expect(gmail.wire).toEqual([]);
	});

	it("waits for a renewal that never ends only as long as the hub may take to stop", async () => {
		const other = await gmail.approve(),
			begun = Promise.withResolvers<void>(),
			never = Promise.withResolvers<never>();
		renewToken(gmail.hub.port, other, 60_000);
		gmail.google.refresh = () => {
			begun.resolve();
			return never.promise;
		};
		void read(profile, { refreshAheadMs: 300_000 }, undefined, other.binding.accountId);
		await begun.promise;
		let drained = false;
		const draining = reader.drain().then(() => {
			drained = true;
		});
		await gmail.pass(HUB_DRAIN_MS - 1_000);
		expect(drained).toBe(false);
		await gmail.pass(1_000);
		await draining;
		never.reject(new CredentialRefreshError("temporary"));
	});

	it.each([
		["temporary", "unavailable"],
		["invalid_grant", "auth"],
	] as const)(
		"tells a refresh that failed as %s from an ended sign-in: %s",
		async (kind, failure) => {
			const other = await gmail.approve();
			renewToken(gmail.hub.port, other, -1_000);
			gmail.google.refresh = () => Promise.reject(new CredentialRefreshError(kind));
			expect(
				await read(profile, { refreshAheadMs: 300_000 }, undefined, other.binding.accountId),
			).toEqual({ ok: false, failure });
			expect(gmail.wire).toEqual([]);
		},
	);
});
