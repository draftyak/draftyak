import {
	createFake,
	createGmailFake,
	GMAIL_HOST,
	GMAIL_READONLY_SCOPE,
	manualClock,
} from "@draftyak/fakes";
import { createMockHub } from "@draftyak/plugin-testkit";
import { CHANNEL_V1, channelV1, type ReconcileTarget } from "@draftyak/protocol/channel-v1";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { HostFetchParams, type HostFetchResult } from "@draftyak/protocol/host-channel";
import { createPluginContext, HostError, memoryHost, PluginError } from "@draftyak/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGmailSentPageData } from "../src/read.ts";
import { reconcileGmailSend } from "../src/reconcile.ts";

const PLUGIN = "@example/gmail-reconcile";
const ACCOUNT = "00000000000000000000000001";
const ATTEMPT = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const SECOND = ATTEMPT - 678;
const THREAD = "DYTEST-thread";
const MESSAGE_ID = "<DYTEST+approved=1@mail.draftyak.example>";
const closers: (() => unknown)[] = [];

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(closers.splice(0).map((close) => close()));
});

const mail = (subject: string, messageId?: string) =>
	new TextEncoder().encode(
		[
			"From: owner@draftyak.example",
			"To: ada@draftyak.example",
			`Subject: ${subject}`,
			...(messageId === undefined ? [] : [`Message-ID: ${messageId}`]),
			"",
			`Body of ${subject}.`,
			"",
		].join("\r\n"),
	);

/** FakeGmail behind the testkit's real Gmail read-only broker profile. */
function mailbox() {
	const clock = manualClock(ATTEMPT + 60_000);
	const backend = createGmailFake({
		clock,
		accessGrant: () => ({ scopes: [GMAIL_READONLY_SCOPE], expiresAt: ATTEMPT + 3_600_000 }),
	});
	const requests: string[] = [];
	const upstream = createFake(
		{
			fetch(request) {
				const url = new URL(request.url);
				requests.push(url.searchParams.get("q") ?? url.pathname.split("/").slice(-1).join(""));
				const headers = new Headers(request.headers);
				headers.set("authorization", "Bearer synthetic-reconcile-fixture");
				return backend.fetch(new Request(request, { headers }));
			},
		},
		{ host: GMAIL_HOST },
	);
	const hub = createMockHub({
		mode: "in-memory",
		plugin: {
			manifest: {
				id: PLUGIN,
				version: "1.0.0",
				kind: "channel",
				sdk: "1.0.0",
				runtime: "node",
				isolation: "standard",
				contract: { extension: CHANNEL_V1, version: 1 },
				auth: { kind: "none", scopes: [], requiredGrantedScopes: [] },
				credentials: { mode: "brokered", urlSecrets: [] },
				permissions: {},
				dataClasses: ["gmail.content"],
				license: "Apache-2.0",
				egress: { profile: "gmail-readonly-v1" },
			},
			entry: {
				name: "gmail-reconcile",
				version: "1.0.0",
				plugin: PLUGIN,
				account: ACCOUNT,
				extensions: { [CHANNEL_V1]: extensionDeclaration(channelV1) },
				tools: [],
			},
		},
		upstreams: [upstream],
		account: { id: ACCOUNT, mode: "read_only" },
	});
	const controller = new AbortController();
	closers.push(() => {
		controller.abort();
		return hub.close();
	});
	const context = createPluginContext({ plugin: PLUGIN }, hub.host, controller.signal);
	return {
		requests,
		add(id: string, internalDate: number, labelIds: string[], options: Partial<Seed> = {}) {
			const { threadId = THREAD, messageId } = options;
			const raw = mail(id, messageId);
			backend.addMessage({ id, threadId, raw, labelIds, internalDate });
			return raw;
		},
		run: (target: Partial<EmailTarget> = { threadId: THREAD }) =>
			reconcileGmailSend(context, { attemptAt: ATTEMPT, target: { kind: "email", ...target } }),
		bytes: (raw: unknown) =>
			hub.host.readBlob(String(Object.getOwnPropertyDescriptor(raw, "ref")?.value)),
	};
}
type EmailTarget = Extract<ReconcileTarget, { kind: "email" }>;
interface Seed {
	readonly threadId: string;
	readonly messageId: string;
}

describe("Gmail reconciliation against a mailbox", () => {
	it("returns only the thread's mail sent since the attempt, with its exact bytes", async () => {
		const f = mailbox();
		f.add("before", SECOND - 301_000, ["SENT"]);
		f.add("received", SECOND + 1_000, ["INBOX", "UNREAD"]);
		f.add("older-question", SECOND - 301_000, ["INBOX"], { threadId: "DYTEST-other" });
		f.add("elsewhere", SECOND + 1_000, ["SENT"], { threadId: "DYTEST-other" });
		const raw = f.add("reply", SECOND, ["SENT"]);
		const later = f.add("later", SECOND + 5_000, ["SENT", "TRASH"]);

		const result = await f.run();
		expect(result.complete).toBe(true);
		expect(result.candidates).toMatchObject([
			{
				kind: "email.message",
				providerId: "reply",
				threadId: THREAD,
				internalDate: SECOND,
				labelIds: ["SENT"],
			},
			{ providerId: "later", labelIds: ["SENT", "TRASH"] },
		]);
		const [first, second] = result.candidates;
		if (first?.kind !== "email.message" || second?.kind !== "email.message")
			throw new Error("Expected two mails");
		expect(f.bytes(first.raw)).toEqual(raw);
		expect(f.bytes(second.raw)).toEqual(later);
		expect(Object.isFrozen(result) && Object.isFrozen(result.candidates)).toBe(true);
		expect(f.requests[0]).toBe(`in:sent after:${SECOND / 1_000 - 300}`);
		expect(f.requests).not.toContain("elsewhere");
	});

	it("lists every sent message when the target names no thread", async () => {
		const f = mailbox();
		f.add("one", SECOND + 2_000, ["SENT"], { threadId: "DYTEST-one" });
		f.add("two", SECOND + 1_000, ["SENT"], { threadId: "DYTEST-two" });
		const result = await f.run({});
		expect(result).toMatchObject({
			candidates: [{ providerId: "two" }, { providerId: "one" }],
			complete: true,
		});
	});

	it("finds the approved Message-ID in whichever thread Gmail filed it", async () => {
		const f = mailbox();
		f.add("noise", SECOND + 1_000, ["SENT"]);
		f.add("reply", SECOND + 1_000, ["SENT"], {
			threadId: "DYTEST-split",
			messageId: MESSAGE_ID,
		});
		const result = await f.run({ threadId: THREAD, rfc822MessageId: MESSAGE_ID });
		expect(result).toMatchObject({
			candidates: [{ providerId: "reply", threadId: "DYTEST-split" }],
			complete: true,
		});
		expect(f.requests).toEqual([
			`in:sent rfc822msgid:${MESSAGE_ID.slice(1, -1)}`,
			"reply",
			"reply",
		]);
	});

	it("scans sent mail when Gmail has replaced the approved Message-ID", async () => {
		const f = mailbox();
		f.add("reply", SECOND + 1_000, ["SENT"], { messageId: "<other@mail.draftyak.example>" });
		const result = await f.run({ threadId: THREAD, rfc822MessageId: MESSAGE_ID });
		expect(result).toMatchObject({ candidates: [{ providerId: "reply" }], complete: true });
		expect(f.requests.slice(0, 2)).toEqual([
			`in:sent rfc822msgid:${MESSAGE_ID.slice(1, -1)}`,
			`in:sent after:${SECOND / 1_000 - 300}`,
		]);
	});

	it("finds a reply that Gmail moved to a new thread under another Message-ID", async () => {
		const f = mailbox();
		f.add("question", SECOND - 86_400_000, ["INBOX"]);
		const raw = f.add("reply", SECOND + 1_000, ["SENT"], {
			threadId: "DYTEST-split",
			messageId: "<other@mail.draftyak.example>",
		});
		const result = await f.run({ threadId: THREAD, rfc822MessageId: MESSAGE_ID });
		expect(result).toMatchObject({
			candidates: [{ providerId: "reply", threadId: "DYTEST-split" }],
			complete: true,
		});
		const [found] = result.candidates;
		if (found?.kind !== "email.message") throw new Error("Expected a mail");
		expect(f.bytes(found.raw)).toEqual(raw);
	});

	it.each(["<a~b@mail.draftyak.example>", '<"quoted"@mail.draftyak.example>', "<no-host>"])(
		"doesn't put the unusual Message-ID %s into a search",
		async (rfc822MessageId) => {
			const f = mailbox();
			expect(await f.run({ threadId: THREAD, rfc822MessageId })).toEqual({
				candidates: [],
				complete: true,
			});
			expect(f.requests).toEqual([`in:sent after:${SECOND / 1_000 - 300}`]);
		},
	);

	it("never takes scheduled mail or a draft for a sent message", async () => {
		const f = mailbox();
		f.add("scheduled", SECOND + 1_000, ["SCHEDULED"], { messageId: MESSAGE_ID });
		f.add("queued", SECOND + 1_000, ["SENT", "SCHEDULED"]);
		f.add("draft", SECOND + 1_000, ["SENT", "DRAFT"]);
		f.add("composed", SECOND + 1_000, ["DRAFT"]);
		expect(await f.run({ threadId: THREAD, rfc822MessageId: MESSAGE_ID })).toEqual({
			candidates: [],
			complete: true,
		});
	});

	it.each([
		["under the approved Message-ID", { rfc822MessageId: MESSAGE_ID, threadId: "DYTEST-none" }],
		["in the thread", { threadId: THREAD }],
		["in a new thread", { threadId: "DYTEST-none" }],
	])("can't rule out a message %s dated just before the attempt", async (_name, target) => {
		const f = mailbox();
		f.add("skewed", SECOND - 1_000, ["SENT"], { messageId: MESSAGE_ID });
		expect(await f.run(target)).toEqual({ candidates: [], complete: false });
	});
});

const json = (value: unknown, status = 200, headers: [string, string][] = []): HostFetchResult => ({
	status,
	headers: [["content-type", "application/json"], ...headers],
	body: { base64: Buffer.from(JSON.stringify(value)).toString("base64url") },
});
const row = (id: string) => ({ id, threadId: THREAD });
const metadata = (id: string, date = SECOND + 1_000) =>
	json({ ...row(id), labelIds: ["SENT"], internalDate: String(date) });
const raw: HostFetchResult = { status: 200, headers: [], body: { ref: ACCOUNT } };
const thread = (id: string, dates = [SECOND - 86_400_000, SECOND + 1_000]) =>
	json({
		id,
		messages: dates.map((date, at) => ({
			id: `${id}-${at}`,
			threadId: id,
			labelIds: ["SENT"],
			internalDate: String(date),
		})),
	});

/** Scripted SDK wire results only; `read` answers each message's metadata request, `start` a thread's. */
function wire(
	list: (page: number) => HostFetchResult,
	read: (id: string) => HostFetchResult | Promise<HostFetchResult> = metadata,
	start: (id: string) => HostFetchResult = thread,
) {
	const controller = new AbortController();
	const reads: string[] = [];
	const threads: string[] = [];
	let pages = 0;
	const host = memoryHost((method, params) => {
		if (method !== "host/fetch") throw new HostError("UNSUPPORTED");
		const request = HostFetchParams.parse(params);
		const url = new URL(request.url);
		if (url.searchParams.has("q")) return list(++pages);
		if (request.saveAs) return raw;
		const id = url.pathname.split("/").at(-1) ?? "";
		if (url.pathname.includes("/threads/")) {
			threads.push(id);
			return start(id);
		}
		reads.push(id);
		return read(id);
	});
	closers.push(() => {
		controller.abort();
		host.close();
	});
	const context = createPluginContext({ plugin: PLUGIN }, host, controller.signal);
	return {
		context,
		reads,
		threads,
		abort: () => controller.abort(),
		get pages() {
			return pages;
		},
		run: () =>
			reconcileGmailSend(context, {
				attemptAt: ATTEMPT,
				target: { kind: "email", threadId: THREAD },
			}),
	};
}
async function failure(work: Promise<unknown>): Promise<unknown> {
	const error = await work.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	if (!(error instanceof PluginError)) throw new Error("Expected a plugin error");
	return error.result;
}

describe("Gmail reconciliation of partial answers", () => {
	it("reads the fifty oldest messages and reports the rest as unscanned", async () => {
		const ids = Array.from({ length: 51 }, (_, at) => `m${at}`);
		const f = wire(
			() => json({ messages: ids.toReversed().map(row) }),
			(id) => metadata(id, SECOND + Number(id.slice(1)) * 1_000),
		);
		const result = await f.run();
		expect(result.complete).toBe(false);
		expect(result.candidates).toMatchObject(ids.slice(0, 50).map((providerId) => ({ providerId })));
		expect(f.reads).toEqual(ids.slice(0, 50));
	});

	it("reads the thread's own mail first and nothing of older threads", async () => {
		const others = Array.from({ length: 50 }, (_, at) => ({ id: `m${at}`, threadId: `t${at}` }));
		const f = wire(() => json({ messages: [row("reply"), ...others] }));
		const result = await f.run();
		expect(result.candidates).toMatchObject([{ providerId: "reply" }]);
		expect(result.complete).toBe(false);
		expect(f.reads).toEqual(["reply"]);
		expect(f.threads).toHaveLength(49);
	});

	it.each([
		["vanished", () => json({}, 404)],
		["failing", () => json({}, 503)],
		["wrong", () => thread("DYTEST-wrong")],
		["empty", (id: string) => thread(id, [])],
		["undated", (id: string) => json({ id, messages: [{ id: "m1", threadId: id, labelIds: [] }] })],
	])("calls the scan incomplete after a %s thread elsewhere", async (_name, start) => {
		const f = wire(
			() => json({ messages: [{ id: "elsewhere", threadId: "DYTEST-other" }, row("reply")] }),
			metadata,
			start,
		);
		const result = await f.run();
		expect(result.candidates).toMatchObject([{ providerId: "reply" }]);
		expect(result.complete).toBe(false);
		expect(f.reads).toEqual(["reply"]);
	});

	it("stops listing after four pages and calls the scan incomplete", async () => {
		const f = wire((page) =>
			json({
				messages: [{ id: `m${page}`, threadId: "DYTEST-other" }],
				nextPageToken: `next-${page}`,
			}),
		);
		expect(await f.run()).toEqual({ candidates: [], complete: false });
		expect(f.pages).toBe(4);
		expect(f.reads).toEqual([]);
	});

	it("follows pages to the end and reads a repeated message once", async () => {
		const f = wire((page) =>
			json(
				page === 1
					? { messages: [row("new"), row("old")], nextPageToken: "next" }
					: { messages: [row("old"), row("older")] },
			),
		);
		const result = await f.run();
		expect(result.complete).toBe(true);
		expect(f.pages).toBe(2);
		expect(f.reads.toSorted()).toEqual(["new", "old", "older"]);
	});

	it.each([
		["a vanished message", () => json({}, 404)],
		[
			"a message the host finds too large",
			() => {
				throw new HostError("TOO_LARGE");
			},
		],
		["malformed metadata", () => json({ id: "bad" })],
		["a server failure", () => json({}, 503)],
		["another message's metadata", () => metadata("other")],
		[
			"a message that changed thread",
			() => {
				const internalDate = String(SECOND + 1_000);
				return json({ id: "bad", threadId: "moved", labelIds: ["SENT"], internalDate });
			},
		],
	] as const)("keeps what it found and calls the scan incomplete after %s", async (_name, bad) => {
		const f = wire(
			() => json({ messages: ["last", "bad", "first"].map(row) }),
			(id) => (id === "bad" ? bad() : metadata(id)),
		);
		const result = await f.run();
		expect(result.candidates).toMatchObject([{ providerId: "first" }, { providerId: "last" }]);
		expect(result.complete).toBe(false);
	});

	it.each([
		[401, "AUTH_EXPIRED", {}],
		[403, "PERMISSION_DENIED", {}],
		[429, "RATE_LIMITED", { retryAfterMs: 60_000 }],
	])("reports HTTP %i when nothing was found before it", async (status, code, rest) => {
		const refusal = () => json({}, status, [["retry-after", "60"]]);
		const listing = wire(refusal);
		expect(await failure(listing.run())).toEqual({ code, ...rest });
		const reading = wire(() => json({ messages: [row("one"), row("two")] }), refusal);
		expect(await failure(reading.run())).toEqual({ code, ...rest });
		expect(reading.reads).toEqual(["two"]);
	});

	it.each([401, 403, 429])("keeps what it found before HTTP %i and stops", async (status) => {
		const f = wire(
			() => json({ messages: ["last", "limited", "first"].map(row) }),
			(id) => (id === "first" ? metadata(id) : json({}, status)),
		);
		const result = await f.run();
		expect(result.candidates).toMatchObject([{ providerId: "first" }]);
		expect(result.complete).toBe(false);
		expect(f.reads).toEqual(["first", "limited"]);
	});

	it.each([
		["a malformed page", () => json({ messages: [{ id: "one" }] })],
		["a server failure", () => json({}, 500)],
	])("fails without a verdict on %s", async (_name, list) => {
		const f = wire(list);
		expect(await failure(f.run())).toEqual({ code: "TRANSIENT" });
		expect(f.reads).toEqual([]);
	});

	it("answers before the host gives up on a slow scan", async () => {
		vi.useFakeTimers();
		const held = Promise.withResolvers<HostFetchResult>();
		const f = wire(
			() => json({ messages: ["slow", "first"].map(row) }),
			(id) => (id === "first" ? metadata(id) : held.promise),
		);
		const running = f.run();
		await vi.advanceTimersByTimeAsync(20_000);
		const result = await running;
		expect(result.candidates).toMatchObject([{ providerId: "first" }]);
		expect(result.complete).toBe(false);
		held.resolve(metadata("slow"));
	});

	it("reports nothing it found once the call is cancelled", async () => {
		const entered = Promise.withResolvers<void>();
		const held = Promise.withResolvers<HostFetchResult>();
		const f = wire(
			() => json({ messages: ["slow", "first"].map(row) }),
			(id) => {
				if (id === "first") return metadata(id);
				entered.resolve();
				return held.promise;
			},
		);
		const running = failure(f.run());
		await entered.promise;
		f.abort();
		expect(await running).toEqual({ code: "TRANSIENT" });
		held.resolve(metadata("slow"));
	});

	it("refuses a chat target without a request", async () => {
		const f = wire(() => json({}));
		const target = { kind: "chat" as const, channelId: "C1" };
		expect(await failure(reconcileGmailSend(f.context, { attemptAt: ATTEMPT, target }))).toEqual({
			code: "UNSUPPORTED",
		});
		expect(f.pages).toBe(0);
	});

	it.each([
		["a negative time", { attemptAt: -1, target: { kind: "email" } }],
		["a time past any search", { attemptAt: 8_640_000_000_000_000, target: { kind: "email" } }],
		["an injected header", idTarget("<a@b.example>\r\nBcc: <c@d.example>")],
		["a bare id", idTarget("a@b.example")],
		["an unknown field", { attemptAt: ATTEMPT, target: { kind: "email" }, resend: true }],
		["an active target", new Proxy({ attemptAt: ATTEMPT, target: { kind: "email" } }, {})],
	])("refuses %s without a request", async (_name, args) => {
		const f = wire(() => json({}));
		expect(await failure(reconcileGmailSend(f.context, args as never))).toEqual({
			code: "INVALID_INPUT",
		});
		expect(f.pages).toBe(0);
	});

	it.each(["", "in:inbox", "after:1 in:inbox", "after:-1", "rfc822msgid:a", "rfc822msgid:a b@c"])(
		"can't search for %j",
		async (search) => {
			const f = wire(() => json({}));
			expect(await failure(fetchGmailSentPageData(f.context, search))).toEqual({
				code: "INVALID_INPUT",
			});
			expect(f.pages).toBe(0);
		},
	);
});

function idTarget(rfc822MessageId: string) {
	return { attemptAt: ATTEMPT, target: { kind: "email", rfc822MessageId } };
}
