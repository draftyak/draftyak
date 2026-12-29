import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSlackReadFake, createSlackSendFake, SLACK_READ_HOST } from "@draftyak/fakes/slack";
import { sha256Hex } from "@draftyak/protocol/hash";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import {
	classifySlackRequest,
	renderSlackRequest,
	type SlackRenderedRequest,
} from "../../src/channels/slack/index.ts";
import {
	MAX_RECONCILE_PAGE_BYTES,
	MAX_RECONCILE_PAGES,
	reconcileSlackSend,
	type SlackHistoryReader,
	type SlackReconcilePorts,
} from "../../src/channels/slack/reconcile.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { SendTicketStorage } from "../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../src/outbox/tickets.ts";
import { HubStore } from "../../src/store/store.ts";
import { observe, READ_1 } from "../outbox/scheduler-fixture.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const CHANNEL = "CDYTEST01";
const OWNER = "UDYTEST01";
const OTHER = "UDYTEST02";
const ROOT = "1759999000.000100";
const ELSEWHERE = "1759998000.000100";
const RAW = "DYTEST Q&A: 1 < 2 > 0";
const FOOTER = "DYTEST <footer>";
const STORED = "DYTEST Q&amp;A: 1 &lt; 2 &gt; 0\nDYTEST &lt;footer&gt;";
const TOKEN = "DYTEST-send-user";
const INCOMPLETE = { state: "incomplete" };
const NOT_FOUND = { state: "not_found" };

const accountId = newId();
const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-slack-reconcile-"));
const key = new MasterKey(randomBytes(32));
const auditKey = key.derive("audit");
const audit = new AuditChain(auditKey);
auditKey.fill(0);
const time = { wall: 1_760_000_000_000, mono: 1_000 * SECOND };
const clock: TimerClock = {
	...systemClock,
	wallMs: () => time.wall,
	monotonicMs: () => time.mono,
};
/** Time goes by on both clocks. A change of time.wall alone is a clock that somebody set. */
function pass(ms: number): void {
	time.wall += ms;
	time.mono += ms;
}
const storeOptions = {
	filename: path.join(dir, "hub.db"),
	nativeBinding,
	masterKey: key,
	migrations: {
		audit: path.join(migrations, "audit"),
		credentials: path.resolve(import.meta.dirname, "../../src/credentials/migrations"),
		tickets: path.resolve(import.meta.dirname, "../../src/outbox/migrations"),
	},
};
function start(store: HubStore) {
	const vault = new CredentialVault(store, audit, key);
	return {
		store,
		vault,
		ledger: new SendTicketLedger(store, audit, vault, key, clock),
		storage: new SendTicketStorage(store, audit, vault, key, clock),
	};
}
let hub: ReturnType<typeof start>;
let credentialReference: string;
function stop(): void {
	hub.storage.destroy();
	hub.ledger.destroy();
	hub.store.close();
}
/** The monotonic clock starts again with the process. */
function restart(): void {
	stop();
	time.mono = SECOND;
	hub = start(new HubStore(storeOptions));
}
beforeAll(async () => {
	const store = new HubStore({ ...storeOptions, create: true });
	for (const name of ["audit", "credentials", "tickets"]) await store.migrate(name);
	hub = start(store);
	credentialReference = store.write((tx) =>
		hub.vault.createInTransaction(
			tx,
			{ ownerKind: "account", ownerId: accountId, kind: "slack-token" },
			{ kind: "slack-token", accessToken: "DYTEST-stored-token", expiresAt: null },
		),
	);
});
afterAll(() => {
	stop();
	audit.destroy();
	key.destroy();
	rmSync(dir, { recursive: true, force: true });
});

/** Allows one rendered message in the real ledger, by default well after the one before. */
function issue(
	change: object = {},
	{ gap = 10 * MINUTE, ...wire }: { gap?: number; url?: string; body?: string } = {},
) {
	pass(gap);
	const at = time.wall;
	const rendered = renderSlackRequest({
		channelId: CHANNEL,
		text: RAW,
		footer: FOOTER,
		authors: ["ai"],
		broadcast: false,
		...change,
	});
	const body = wire.body ?? rendered.body;
	const request = {
		method: rendered.method,
		url: wire.url ?? rendered.url,
		contentType: rendered.contentType,
		headers: rendered.headers,
		body: Buffer.from(body),
	};
	const outboxId = newId();
	const instanceId = newId();
	const ticket = hub.store.write((tx) =>
		hub.storage.insertInTransaction(tx, {
			...request,
			outboxId,
			instanceId,
			accountId,
			credentialReference,
			credentialGeneration: 1,
			credentialKind: "slack-token",
			epoch: 3,
			contentHash: sha256Hex("DYTEST content"),
			flagsHash: sha256Hex("DYTEST flags"),
			notBefore: null,
			deliverBy: at + 2 * MINUTE,
			approvedHeadersSha256: rendered.headersSha256,
			approvedBodySha256: sha256Hex(body),
		}),
	);
	return {
		outboxId,
		at,
		rendered,
		redeem: () => hub.ledger.redeem({ ...request, ticket, instanceId }),
	};
}
/** Sends it too. */
function dispatch(...input: Parameters<typeof issue>) {
	const { redeem, ...issued } = issue(...input);
	return { ...issued, dispatch: hub.ledger.beginDispatch(redeem()).dispatch };
}
/** Slack took it. The ledger ends an attempt as sent only with Slack's receipt, which nobody reads here. */
function taken(...input: Parameters<typeof dispatch>) {
	const sent = dispatch(...input);
	hub.storage.write((tx) => {
		const row = hub.storage.find(tx, "outbox_id", sent.outboxId);
		if (!row) throw new Error("DYTEST attempt missing");
		hub.storage.transition(tx, row, "SENT");
	});
	return sent;
}
/** An attempt whose answer never came, ten minutes later. */
function lost(...input: Parameters<typeof dispatch>) {
	const sent = dispatch(...input);
	hub.ledger.recordOutcome(sent.dispatch, "UNKNOWN");
	pass(10 * MINUTE);
	return sent;
}
const reconcile = (
	outboxId: string,
	read: SlackHistoryReader,
	ports: Partial<SlackReconcilePorts> = {},
	signal?: AbortSignal,
) =>
	reconcileSlackSend(
		{ storage: hub.storage, clock, read, ...ports },
		{ outboxId, account: { id: accountId, selfUserId: OWNER } },
		signal,
	);

/** Slack's own time in an answer that arrives now. */
function date(slackMs = time.wall) {
	const wall = time.wall;
	const mono = clock.monotonicMs();
	const times = { requestWall: wall, requestMono: mono, responseWall: wall, responseMono: mono };
	return observe(slackMs, times, READ_1, accountId);
}
/** A synthetic Slack that really stores what the hub posts. */
function workspace(nowMs = time.wall) {
	const slack = createSlackReadFake({
		nowMs,
		ownerId: OWNER,
		conversations: [
			{
				id: CHANNEL,
				name: "DYTEST room",
				kind: "public_channel",
				member: true,
				archived: false,
				sharing: "none",
				memberCount: 2,
			},
		],
	});
	const sender = createSlackSendFake({ read: slack, userToken: TOKEN });
	const local = (url: string): URL => {
		const target = new URL(url);
		target.hostname = SLACK_READ_HOST;
		return target;
	};
	const urls: string[] = [];
	const read: SlackHistoryReader = async ({ url }, signal) => {
		urls.push(url);
		const response = await slack.fetch(local(url), { signal });
		const body = new Uint8Array(await response.arrayBuffer());
		return { status: response.status, body, date: date(slack.clock.now()) };
	};
	const post = (request: SlackRenderedRequest) =>
		sender.fetch(local(request.url), {
			method: request.method,
			headers: { ...Object.fromEntries(request.headers), authorization: `Bearer ${TOKEN}` },
			body: request.body,
		});
	return { slack, sender, read, urls, post };
}

const ts = (ms: number): string =>
	`${Math.floor(ms / SECOND)}.${String(ms % SECOND).padStart(3, "0")}000`;
const row = (at: number, change: object = {}) => ({
	type: "message",
	user: OWNER,
	ts: ts(at + SECOND),
	text: STORED,
	...change,
});
const page = (messages: readonly unknown[], next = "", change: object = {}) => ({
	ok: true,
	messages,
	has_more: next !== "",
	response_metadata: { next_cursor: next },
	...change,
});
/** Answers each request with the next page, a raw body, an empty page under another status or a failure. */
function scripted(...answers: readonly (object | string | number)[]) {
	const urls: string[] = [];
	const read: SlackHistoryReader = async ({ url }) => {
		const answer = answers[urls.length];
		urls.push(url);
		if (answer === undefined || answer instanceof Error) throw new Error("DYTEST no answer");
		const status = typeof answer === "number" ? answer : 200;
		const body =
			typeof answer === "string" ? answer : JSON.stringify(status === 200 ? answer : page([]));
		return { status, body: Buffer.from(body), date: date() };
	};
	return { read, urls };
}
const found = (at: number) => ({ state: "found", channelId: CHANNEL, ts: ts(at + SECOND) });

describe("finding out whether an unanswered Slack message was posted", () => {
	it("finds a message with &, < and > whose answer was lost, and only reads to do so", async () => {
		const sent = dispatch();
		const { slack, sender, read, urls, post } = workspace();
		sender.faults.add({ kind: "drop", method: "POST", path: "/api/chat.postMessage", after: true });
		await expect(post(sent.rendered)).rejects.toThrow("fetch failed");
		hub.ledger.recordOutcome(sent.dispatch, "UNKNOWN");
		slack.clock.advance(10 * MINUTE);
		pass(10 * MINUTE);

		const result = await reconcile(sent.outboxId, read);
		expect(result).toEqual({ state: "found", channelId: CHANNEL, ts: `${ts(sent.at)}000` });
		expect(urls.map((url) => classifySlackRequest({ method: "GET", url }))).toEqual(["read"]);
		expect(sender.recorder.takeRequests()).toHaveLength(1);
	});

	it("reports a message that never arrived as not found and posts nothing", async () => {
		const sent = lost();
		const { sender, read, urls } = workspace(time.wall + MINUTE);
		expect(await reconcile(sent.outboxId, read)).toEqual(NOT_FOUND);
		expect(urls).toHaveLength(1);
		expect(sender.recorder.takeRequests()).toEqual([]);
		expect(hub.ledger.getAttempt(sent.outboxId)?.state).toBe("UNKNOWN");
	});

	it("never calls a message missing while the hub's clock is wrong", async () => {
		const sent = dispatch();
		const { slack, read, post } = workspace(time.wall - 5 * MINUTE);
		expect((await post(sent.rendered)).status).toBe(200);
		hub.ledger.recordOutcome(sent.dispatch, "UNKNOWN");
		slack.clock.advance(10 * MINUTE);
		pass(10 * MINUTE);
		expect(await reconcile(sent.outboxId, read)).toEqual(INCOMPLETE);
		slack.clock.advance(10 * MINUTE);
		expect(await reconcile(sent.outboxId, read)).toEqual(INCOMPLETE);
	});

	it.each([
		[3 * MINUTE, "incomplete"],
		[5 * MINUTE, "incomplete"],
		[-5 * MINUTE, "incomplete"],
		[MINUTE, "found"],
	])(
		"allows for a clock that was %i ms ahead during the send and is right again",
		async (ahead, state) => {
			time.wall += ahead;
			const sent = dispatch({ text: `DYTEST ${ahead}` });
			const { slack, read, post } = workspace(time.wall - ahead);
			expect((await post(sent.rendered)).status).toBe(200);
			hub.ledger.recordOutcome(sent.dispatch, "UNKNOWN");
			time.wall -= ahead;
			slack.clock.advance(10 * MINUTE);
			pass(10 * MINUTE);
			expect(await reconcile(sent.outboxId, read)).toMatchObject({ state });
		},
	);

	it("calls a message missing only while the hub's clocks agree with each other and with Slack's", async () => {
		const sent = lost();
		const outcome = async (aheadMs: number) => {
			const { read } = scripted(page([]));
			const other: SlackHistoryReader = async (...call) => ({
				...(await read(...call)),
				date: date(time.wall - aheadMs),
			});
			return (await reconcile(sent.outboxId, other)).state;
		};
		expect(await outcome(114 * SECOND)).toBe("not_found");
		expect(await outcome(117 * SECOND)).toBe("incomplete");
		expect(await outcome(-113 * SECOND)).toBe("not_found");
		expect(await outcome(-116 * SECOND)).toBe("incomplete");
		time.wall += 5 * SECOND;
		expect(await outcome(0)).toBe("not_found");
		time.wall++;
		expect(await outcome(0)).toBe("incomplete");
		time.wall -= 5 * SECOND + 1;
	});

	it("asks nothing while the request may still be on its way", async () => {
		const sent = lost();
		const { read, urls } = scripted(page([row(sent.at)]));
		pass(sent.at + 210 * SECOND - time.wall);
		expect(await reconcile(sent.outboxId, read)).toEqual(INCOMPLETE);
		expect(urls).toEqual([]);
		pass(1);
		expect(await reconcile(sent.outboxId, read)).toEqual(found(sent.at));
	});

	it("asks for exactly the conversation and the time the request could have been posted in", async () => {
		const sent = lost();
		const { read, urls } = scripted(page([], "DYTEST+next="), page([]));
		await reconcile(sent.outboxId, read);
		const query = `channel=${CHANNEL}&oldest=${ts(sent.at - 2 * MINUTE)}&latest=${ts(sent.at + 210 * SECOND)}&inclusive=true&limit=100`;
		expect(urls).toEqual([
			`https://slack.com/api/conversations.history?${query}`,
			`https://slack.com/api/conversations.history?${query}&cursor=DYTEST%2Bnext%3D`,
		]);
	});

	it("matches text the owner typed with bare &, < and > as Slack escapes it", async () => {
		const text = "DYTEST a & b < c &amp; <@UDYTEST02>";
		const sent = lost({ authors: ["owner"], text, footer: "" });
		const stored = (value: string) => scripted(page([row(sent.at, { text: value })])).read;
		const escaped = "DYTEST a &amp; b &lt; c &amp; <@UDYTEST02>";
		expect(await reconcile(sent.outboxId, stored(text))).toEqual(found(sent.at));
		expect(await reconcile(sent.outboxId, stored(escaped))).toEqual(found(sent.at));
		const literal = "DYTEST a &amp; b &lt; c &amp; &lt;@UDYTEST02&gt;";
		expect(await reconcile(sent.outboxId, stored(literal))).toEqual(INCOMPLETE);
	});

	it("accepts what Slack itself adds to a plain message", async () => {
		const sent = lost();
		const added = {
			team: "TDYTEST01",
			app_id: "ADYTEST01",
			bot_id: "BDYTEST01",
			blocks: [{ type: "rich_text", elements: [] }],
			reactions: [{ name: "eyes", users: [OTHER], count: 1 }],
			thread_ts: ts(sent.at + SECOND),
			reply_count: 1,
		};
		const { read } = scripted(
			page([row(sent.at + MINUTE, { text: "DYTEST" }), row(sent.at, added)]),
		);
		expect(await reconcile(sent.outboxId, read)).toEqual(found(sent.at));
	});

	it.each<[string, object, object]>([
		["another person's message", { user: OTHER }, NOT_FOUND],
		["a reply in some thread", { thread_ts: ROOT }, NOT_FOUND],
		["the text before it was rendered", { text: `${RAW}\n${FOOTER}` }, INCOMPLETE],
		["a changed text", { text: `${STORED}!` }, INCOMPLETE],
		["a message without an author", { user: undefined }, INCOMPLETE],
		["an edited message", { edited: { user: OWNER, ts: ROOT } }, INCOMPLETE],
		["a message of another kind", { subtype: "me_message" }, INCOMPLETE],
		["a message with a file", { files: [{ id: "FDYTEST01" }] }, INCOMPLETE],
		["a message with an attachment", { attachments: [{ text: "DYTEST" }] }, INCOMPLETE],
		["a message with other blocks", { blocks: [{ type: "image" }] }, INCOMPLETE],
		["a message typed in a Slack app", { client_msg_id: "DYTEST-typed" }, INCOMPLETE],
		["a message with a field the hub doesn't know", { dytest_new: true }, INCOMPLETE],
		["an entry that isn't a message", { type: "dytest" }, INCOMPLETE],
		["a message without a valid time", { ts: "DYTEST" }, INCOMPLETE],
	])("never takes %s for the sent one", async (_name, change, expected) => {
		const sent = lost();
		const { read } = scripted(page([row(sent.at, change)]));
		expect(await reconcile(sent.outboxId, read)).toEqual(expected);
	});

	it("never takes a message from outside the send window for the sent one", async () => {
		const sent = lost();
		const at = async (ms: number) =>
			(await reconcile(sent.outboxId, scripted(page([row(0, { ts: ts(ms) })])).read)).state;
		expect(await at(sent.at - 2 * MINUTE - 1)).toBe("incomplete");
		expect(await at(sent.at - 2 * MINUTE)).toBe("found");
		expect(await at(sent.at + 210 * SECOND)).toBe("found");
		expect(await at(sent.at + 210 * SECOND + 1)).toBe("incomplete");
	});

	it("never settles on one of two messages with the same text", async () => {
		const sent = lost();
		const first = row(sent.at);
		const second = row(sent.at + SECOND);
		const edited = row(sent.at + SECOND, { edited: { user: OWNER, ts: ROOT } });
		const outcome = (...pages: object[]) => reconcile(sent.outboxId, scripted(...pages).read);
		expect(await outcome(page([first, second]))).toEqual(INCOMPLETE);
		expect(await outcome(page([first, edited]))).toEqual(INCOMPLETE);
		expect(await outcome(page([first], "DYTEST-2"), page([second]))).toEqual(INCOMPLETE);
		expect(await outcome(page([first], "DYTEST-2"), page([]))).toEqual(found(sent.at));
	});

	it("never credits one message to two attempts at the same message", async () => {
		const outcome = async (
			change: object,
			first: "SENT" | "FAILED" | "UNKNOWN",
			gap = 10 * SECOND,
			wire: { url?: string; body?: string } = {},
		) => {
			if (first === "SENT") taken(change, wire);
			else hub.ledger.recordOutcome(dispatch(change, wire).dispatch, first);
			const sent = lost({}, { gap });
			return (await reconcile(sent.outboxId, scripted(page([row(sent.at)])).read)).state;
		};
		expect(await outcome({}, "SENT")).toBe("incomplete");
		expect(await outcome({}, "UNKNOWN")).toBe("incomplete");
		// The owner's own words go out as typed, but Slack stores the same text for both.
		expect(await outcome({ authors: ["owner"] }, "SENT")).toBe("incomplete");
		expect(await outcome({ text: "DYTEST" }, "SENT")).toBe("found");
		expect(await outcome({ threadTs: ROOT }, "SENT")).toBe("found");
		expect(await outcome({ channelId: "CDYTEST02" }, "SENT")).toBe("found");
		expect(await outcome({}, "FAILED")).toBe("found");
		expect(await outcome({}, "SENT", 10 * MINUTE)).toBe("found");
		const mail = { url: "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send" };
		expect(await outcome({}, "SENT", 10 * SECOND, { ...mail, body: "DYTEST" })).toBe("found");
	});

	it("doesn't count an equal message that was allowed but never sent in time", async () => {
		const late = issue();
		pass(MINUTE + 1);
		expect(late.redeem).toThrow();
		expect(hub.ledger.getAttempt(late.outboxId)?.state).toBe("EXPIRED");
		const sent = lost({}, { gap: 10 * SECOND });
		expect(await reconcile(sent.outboxId, scripted(page([row(sent.at)])).read)).toEqual(
			found(sent.at),
		);
	});

	it("never credits a message from before the clock was set to one from after it", async () => {
		time.wall += 10 * MINUTE;
		taken();
		time.wall -= 10 * MINUTE;
		const sent = lost({}, { gap: MINUTE });
		const { read } = scripted(page([row(sent.at - MINUTE)]));
		expect(await reconcile(sent.outboxId, read)).toEqual(INCOMPLETE);
	});

	it("notices another attempt that starts while the history is being read", async () => {
		const sent = lost();
		pass(sent.at + 211 * SECOND - time.wall);
		const { read } = scripted(page([row(sent.at)]));
		const during: SlackHistoryReader = (...call) => {
			dispatch({}, { gap: 0 });
			return read(...call);
		};
		expect(await reconcile(sent.outboxId, during)).toEqual(INCOMPLETE);
	});

	it.each<[string, (rows: readonly unknown[]) => readonly (object | string | number)[]]>([
		["more messages without a way to read them", (rows) => [page(rows, "", { has_more: true })]],
		["messages hidden by the workspace's plan", (rows) => [page(rows, "", { is_limited: true })]],
		["no word on whether there is more", (rows) => [page(rows, "", { has_more: undefined })]],
		["a refusal", (rows) => [page(rows, "", { ok: false, error: "missing_scope" })]],
		["no list of messages", () => [page([], "", { messages: "" })]],
		["a repeated page", (rows) => [page(rows, "DYTEST-2"), page([], "DYTEST-2"), page([])]],
		["a rate limit on the next page", (rows) => [page(rows, "DYTEST-2"), 429]],
		["a lost next page", (rows) => [page(rows, "DYTEST-2"), new Error("DYTEST")]],
		["half a page", (rows) => [JSON.stringify(page(rows)).slice(0, -1)]],
		["a field given twice", (rows) => [JSON.stringify(page(rows)).replace("{", '{"ok":false,')]],
		[
			"a page over the size limit",
			(rows) => [page(rows, "", { x: "x".repeat(MAX_RECONCILE_PAGE_BYTES) })],
		],
	])("decides nothing from a reading with %s", async (_name, answers) => {
		const sent = lost();
		for (const rows of [[row(sent.at)], []])
			expect(await reconcile(sent.outboxId, scripted(...answers(rows)).read)).toEqual(INCOMPLETE);
	});

	it("stops at the page limit without a verdict", async () => {
		const sent = lost();
		const pages = Array.from({ length: MAX_RECONCILE_PAGES }, (_, n) => page([], `DYTEST-${n}`));
		const endless = scripted(...pages, page([row(sent.at)]));
		expect(await reconcile(sent.outboxId, endless.read)).toEqual(INCOMPLETE);
		expect(endless.urls).toHaveLength(MAX_RECONCILE_PAGES);
	});

	it("looks for a reply only in its own thread", async () => {
		const sent = lost({ threadTs: ROOT });
		const root = { ...row(0), ts: ROOT, thread_ts: ROOT };
		const reply = row(sent.at, { thread_ts: ROOT });
		const outcome = async (...rows: object[]) => {
			const { read, urls } = scripted(page(rows));
			const result = await reconcile(sent.outboxId, read);
			expect(new URL(urls[0] ?? "").pathname).toBe("/api/conversations.replies");
			expect(new URL(urls[0] ?? "").searchParams.get("ts")).toBe(ROOT);
			return result;
		};
		expect(await outcome(root, reply)).toEqual(found(sent.at));
		expect(await outcome(root)).toEqual(NOT_FOUND);
		expect(await outcome({ ...root, thread_ts: ELSEWHERE }, reply)).toEqual(INCOMPLETE);
		expect(await outcome(root, row(sent.at, { thread_ts: ELSEWHERE }))).toEqual(INCOMPLETE);
		expect(await outcome(root, row(sent.at))).toEqual(INCOMPLETE);
	});

	it("tells a reply that was also sent to the channel from one that wasn't", async () => {
		const plain = lost({ threadTs: ROOT });
		const both = lost({ threadTs: ROOT, broadcast: true });
		const outcome = async (sent: typeof plain, subtype?: string) => {
			const { read } = scripted(page([row(sent.at, { thread_ts: ROOT, subtype })]));
			return (await reconcile(sent.outboxId, read)).state;
		};
		expect(await outcome(plain, "thread_broadcast")).toBe("incomplete");
		expect(await outcome(both)).toBe("incomplete");
		expect(await outcome(both, "thread_broadcast")).toBe("found");
	});

	it("reads nothing more after the time limit or once the caller stops it", async () => {
		const sent = lost();
		const limit = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<Awaited<ReturnType<SlackHistoryReader>>>();
		const signals: AbortSignal[] = [];
		const read: SlackHistoryReader = (_read, signal) => {
			signals.push(signal);
			return answer.promise;
		};
		const timed = { ...clock, after: () => limit.promise };
		const pending = reconcile(sent.outboxId, read, { clock: timed });
		await Promise.resolve();
		limit.resolve();
		expect(await pending).toEqual(INCOMPLETE);
		const late = Buffer.from(JSON.stringify(page([], "DYTEST-2")));
		answer.resolve({ status: 200, body: late, date: date() });
		await new Promise((resolve) => setImmediate(resolve));
		expect(signals.map((signal) => signal.aborted)).toEqual([true]);
		expect(await reconcile(sent.outboxId, read, {}, AbortSignal.abort())).toEqual(INCOMPLETE);
		expect(signals).toHaveLength(1);
	});

	it("refuses anything but an unanswered Slack message of this account before it reads", async () => {
		const sending = dispatch();
		const answered = taken();
		const { rendered } = answered;
		const update = lost({}, { url: "https://slack.com/api/chat.update" });
		const blocks = lost({}, { body: rendered.body.replace("{", '{"blocks":[],') });
		const { read, urls } = scripted(page([]));
		const refused = { name: "SlackCoreError", message: "INVALID_INPUT" };
		for (const outboxId of [sending, answered, update, blocks].map((sent) => sent.outboxId))
			await expect(reconcile(outboxId, read)).rejects.toMatchObject(refused);
		await expect(reconcile(newId(), read)).rejects.toMatchObject(refused);
		const { outboxId } = lost();
		for (const account of [
			{ id: newId(), selfUserId: OWNER },
			{ id: accountId, selfUserId: "" },
		])
			await expect(
				reconcileSlackSend({ storage: hub.storage, clock, read }, { outboxId, account }),
			).rejects.toMatchObject(refused);
		expect(urls).toEqual([]);
	});

	// From here on, no equal message from before a restart may be younger than a day.
	it("finds a message that went out just before the hub crashed", async () => {
		const sent = dispatch({}, { gap: 25 * HOUR });
		const { slack, read, post } = workspace();
		expect((await post(sent.rendered)).status).toBe(200);
		restart();
		expect(hub.ledger.getAttempt(sent.outboxId)?.state).toBe("UNKNOWN");
		slack.clock.advance(10 * MINUTE);
		pass(10 * MINUTE);
		expect(await reconcile(sent.outboxId, read)).toMatchObject({ state: "found" });
	});

	it("never calls a message missing that was sent before a restart", async () => {
		const sent = dispatch({}, { gap: 25 * HOUR });
		restart();
		pass(10 * MINUTE);
		expect(await reconcile(sent.outboxId, scripted(page([])).read)).toEqual(INCOMPLETE);
	});

	it("counts an equal message from before a restart for a day", async () => {
		const outcome = async (gap: number) => {
			taken({}, { gap: 25 * HOUR });
			restart();
			const sent = lost({}, { gap });
			return (await reconcile(sent.outboxId, scripted(page([row(sent.at)])).read)).state;
		};
		expect(await outcome(23 * HOUR)).toBe("incomplete");
		expect(await outcome(25 * HOUR)).toBe("found");
	});
});
