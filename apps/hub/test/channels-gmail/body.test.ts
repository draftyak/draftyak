import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type GmailBodies, GmailBodyEviction } from "../../src/channels/gmail/body.ts";
import { readGmailMessage } from "../../src/channels/gmail/body-read.ts";
import { GmailSync } from "../../src/channels/gmail/sync.ts";
import type { GmailBodyCall, GmailChannelReply } from "../../src/channels/gmail/sync-binding.ts";
import { NativeReplySourceStore } from "../../src/drafts/reply-source.ts";
import { NativeDraftRevisions } from "../../src/drafts/revisions.ts";
import { newId } from "../../src/kernel/ids.ts";
import { COMMITTED_BODY_EVICTION_JOURNAL_SQL } from "../../src/sync/committed-body-eviction.ts";
import { MAX_PARSED_ACCOUNT_BYTES } from "../../src/sync/parsed.ts";
import { RAW_CONTENT_STAGING_MS } from "../../src/sync/raw-store.ts";
import { emailContent } from "../drafts/mailbox-fixture.ts";
import { settle } from "../kernel/fake-clock.ts";
import type { NativeApplyFixture } from "../sync/apply-fixture.ts";
import { rawMail } from "./plugin-port.ts";
import {
	body,
	bodyStores,
	DAY_MS,
	gmailBodies,
	held,
	mail,
	mailbox,
	page,
	refusal,
	reply,
} from "./sync-fixture.ts";

const opened: NativeApplyFixture[] = [];
afterEach(async () => {
	for (const f of opened.splice(0)) await f.cleanup();
});

async function setup(options: { keepDays?: number; changes?: ReturnType<typeof mail>[] } = {}) {
	const box = await mailbox(opened, { bodies: true });
	const stop = new AbortController();
	const woken: string[] = [];
	let bodies: GmailBodies;
	let eviction: GmailBodyEviction;
	const build = () => {
		const { keepDays } = options;
		bodies = gmailBodies(box, {
			wake: (accountId) => woken.push(accountId),
			keepDays,
		});
		eviction = new GmailBodyEviction(box.services, bodies);
	};
	build();
	const sync = () => new GmailSync(box.services).step(box.ref(), stop.signal);
	box.answers.push(reply(page("gh1.p.100", options.changes ?? [mail(1), mail(2), mail(3)])));
	await sync();
	const id = (provider: number) => {
		const found = box.messages().find(({ providerId }) => providerId === `DYTEST-m${provider}`);
		if (!found) throw new Error("DYTEST message is missing");
		return found.id;
	};
	const step = (ref = box.ref()) => bodies.step(ref, stop.signal);
	/** Opens a message and lets the worker serve it. */
	const open = async (messageId: string) => {
		const result = bodies.open(box.ref(), messageId);
		await step();
		return result;
	};
	const sweep = async () => {
		for (let steps = 0; steps < 50; steps++)
			if (!(await eviction.step(box.ref())).worked) return steps;
		throw new Error("The eviction did not end");
	};
	const count = (table: string) =>
		box.rows<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)[0]?.n;
	const search = (text: string) =>
		box.rows("SELECT rowid FROM content_parsed_fts WHERE content_parsed_fts MATCH ?", [
			`"${text}"`,
		]);
	/** Gives a message a parsed body of this JSON. One must have been read before. */
	const fill = (messageId: string, json = LARGEST) => {
		const { seq: _seq, ...row } =
			box.rows<Record<string, string | number>>("SELECT * FROM content_parsed_messages")[0] ?? {};
		const copy = { ...row, parsed_json: json, message_id: messageId };
		box.f.store.write((sql) =>
			sql.run(
				`INSERT INTO content_parsed_messages(${Object.keys(copy)}) VALUES(${Object.keys(copy).fill("?")})
 ON CONFLICT(message_id) DO UPDATE SET parsed_json=excluded.parsed_json`,
				Object.values(copy),
			),
		);
	};
	/** Fetches a message that nobody has opened. */
	const ahead = (provider: number) =>
		bodies.fetch(box.ref(), id(provider), { lane: "background", signal: stop.signal });
	/** Begins a reply to a message that was read. */
	const replyTo = (messageId: string) => {
		const { f, clock, ref } = box;
		const { audit, key } = f.native;
		const revisions = new NativeDraftRevisions(f.store, audit, key, clock);
		const { parsed } = bodyStores(box);
		const replies = new NativeReplySourceStore(f.database, f.store, revisions, parsed, key);
		const [message] = box.rows<{ conversationId: string }>(
			"SELECT conversation_id AS conversationId FROM content_messages WHERE id=?",
			[messageId],
		);
		const bound = {
			draftId: newId(),
			accountId: f.account.id,
			conversationId: message?.conversationId ?? null,
			channel: "email" as const,
		};
		const author = { kind: "owner" as const, id: f.account.userId };
		const draft = { ...bound, author, content: emailContent(), flags: [] };
		f.database.write((scope) => replies.create(scope, draft, { account: ref(), messageId }));
		return {
			draftId: bound.draftId,
			send: (state: string) =>
				f.store.write((sql) =>
					sql.run(
						`INSERT INTO outbox(id,user_id,account_id,draft_id,state,schedule_kind,payload,audit_seq,mac)
 VALUES(?,?,?,?,?,'at','{}',1,?)`,
						[newId(), f.account.userId, f.account.id, bound.draftId, state, "0".repeat(64)],
					),
				),
			discard: () =>
				f.store.write((sql) => revisions.discardInTransaction(sql, { ...bound, expectedRev: 1 })),
		};
	};
	const kept = () =>
		box.rows<{ id: string }>("SELECT message_id AS id FROM gmail_bodies").map(({ id }) => id);
	/** What is left of the messages whose text was removed. */
	const heads = () =>
		box.rows(
			`SELECT id,head_json->>'$.subject.text' AS subject,
 head_json->>'$.from[0].address.text' AS sender,instr(head_json,'DYTEST text') AS text
 FROM content_messages WHERE head_json IS NOT NULL ORDER BY id`,
		);
	return {
		box,
		stop,
		heads,
		woken,
		sync,
		id,
		step,
		open,
		sweep,
		count,
		search,
		fill,
		ahead,
		replyTo,
		kept,
		get bodies() {
			return bodies;
		},
		async restart() {
			await box.restart();
			build();
		},
	};
}

/** Sixteen parsed bodies of this size are all that an account may hold. */
const LARGEST = "0".repeat(4_194_304);
const answer = (provider: number, text = `DYTEST text ${provider}`) =>
	body(mail(provider), rawMail(`m${provider}`, text));

describe("opening a message", () => {
	it("fetches its body once and then serves it without asking Gmail", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1));
		const first = await t.open(t.id(1));
		if (first.kind !== "ready") throw new Error("DYTEST body is missing");
		expect(first.body.providerId).toBe("DYTEST-m1");
		expect(first.body.mail.subject).toBe("m1");
		expect(JSON.stringify(first.body.mail)).toContain("DYTEST text 1");
		expect(t.woken).toEqual([t.box.f.account.id]);
		expect(await t.bodies.open(t.box.ref(), t.id(1))).toEqual(first);
		expect(t.box.bodyCalls).toHaveLength(1);
		expect(t.box.bodyCalls[0]?.message).toEqual({ kind: "email", providerId: "DYTEST-m1" });
		expect(t.box.rows("SELECT id FROM jobs WHERE state IN ('PENDING','RUNNING')")).toHaveLength(0);
	});

	it("shares one fetch between everybody waiting for the same message", async () => {
		const t = await setup();
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		const waiting = [t.bodies.open(t.box.ref(), t.id(1)), t.bodies.open(t.box.ref(), t.id(1))];
		const running = t.step();
		await settle();
		waiting.push(t.bodies.open(t.box.ref(), t.id(1)));
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		call.end(await answer(1)(asked));
		await running;
		const results = await Promise.all(waiting);
		expect(results.map(({ kind }) => kind)).toEqual(["ready", "ready", "ready"]);
		expect(t.box.bodyCalls).toHaveLength(1);
	});

	it("keeps no more than thirty-two bodies waiting, and none for longer than a minute", async () => {
		const t = await setup({ changes: Array.from({ length: 33 }, (_, n) => mail(n + 1)) });
		const waiting = Array.from({ length: 32 }, (_, n) => t.bodies.open(t.box.ref(), t.id(n + 1)));
		expect(await t.bodies.open(t.box.ref(), t.id(33))).toEqual({
			kind: "unavailable",
			reason: "busy",
		});
		for (let turn = 0; turn < 4; turn++) {
			await settle();
			t.box.clock.advance(15_000);
		}
		const results = await Promise.all(waiting);
		expect(new Set(results.map((result) => JSON.stringify(result)))).toEqual(
			new Set([JSON.stringify({ kind: "unavailable", reason: "late" })]),
		);
		expect(await t.step()).toMatchObject({ worked: false });
		expect(t.box.bodyCalls).toEqual([]);
	});

	it("keeps the text of a message when only its labels change", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1));
		await t.open(t.id(1));
		t.box.answers.push(reply(page("gh1.p.110", [{ ...mail(1), labelIds: ["INBOX", "STARRED"] }])));
		await t.sync();
		expect(t.count("content_parsed_messages")).toBe(1);
		expect((await t.bodies.open(t.box.ref(), t.id(1))).kind).toBe("ready");
		expect(t.box.bodyCalls).toHaveLength(1);
	});

	it("reads the stored bytes again after a message moved to another conversation", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1));
		await t.open(t.id(1));
		t.box.answers.push(reply(page("gh1.p.110", [mail(1, { threadId: "DYTEST-t2" })])));
		await t.sync();
		expect(t.count("content_parsed_messages")).toBe(0);
		expect((await t.open(t.id(1))).kind).toBe("ready");
		expect(t.box.bodyCalls).toHaveLength(1);
		expect(t.count("content_parsed_messages")).toBe(1);
	});

	it("finishes from the saved bytes when the process ended before they were read", async () => {
		const t = await setup();
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		void t.bodies.open(t.box.ref(), t.id(1));
		const lost = t.step();
		await settle();
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		await answer(1)(asked);
		await t.restart();
		call.end(refusal("TRANSIENT"));
		await lost;
		expect(t.count("content_parsed_messages")).toBe(0);
		t.box.clock.advance(30_000);
		const again = t.bodies.open(t.box.ref(), t.id(1));
		await t.step();
		t.box.clock.advance(1_000);
		await t.step();
		expect((await again).kind).toBe("ready");
		expect(t.box.bodyCalls).toHaveLength(1);
	});

	it("never fetches mail that is too large or unknown", async () => {
		const t = await setup({ changes: [{ ...mail(1), sizeBytes: 33_554_433 }] });
		expect(await t.open(t.id(1))).toEqual({ kind: "unavailable", reason: "too_large" });
		expect(await t.open(newId())).toEqual({ kind: "unavailable", reason: "missing" });
		expect(t.box.bodyCalls).toEqual([]);
	});

	it("fetches mail older than the configured history only for somebody who opens it", async () => {
		const t = await setup();
		t.box.clock.advance(31 * DAY_MS);
		const { signal } = t.stop;
		const ahead = await t.bodies.fetch(t.box.ref(), t.id(2), { lane: "background", signal });
		expect(ahead).toEqual({ kind: "unavailable", reason: "outside" });
		expect(t.box.bodyCalls).toEqual([]);
		t.box.bodyAnswers.push(answer(2));
		expect((await t.open(t.id(2))).kind).toBe("ready");
	});

	it("removes a message that Gmail no longer has", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(refusal("NOT_FOUND"));
		const messageId = t.id(1);
		expect(await t.open(messageId)).toEqual({ kind: "unavailable", reason: "missing" });
		expect(t.box.messages()).toHaveLength(2);
		expect(t.box.checkpoint().cursor).toBe("gh1.p.100");
		expect(await t.bodies.open(t.box.ref(), messageId)).toEqual({
			kind: "unavailable",
			reason: "missing",
		});
	});

	it("leaves such a message to the end of a listing that is under way", async () => {
		const t = await setup();
		t.box.answers.push(
			refusal("CURSOR_EXPIRED"),
			reply(page("gi1.w.one", [mail(2)], true)),
			reply(page("gh1.p.300", [mail(3)])),
		);
		await t.sync();
		await t.sync();
		const { calls } = t.box;
		t.box.bodyAnswers.push(refusal("NOT_FOUND"));
		expect(await t.open(t.id(1))).toEqual({ kind: "unavailable", reason: "missing" });
		expect(t.box.messages()).toHaveLength(3);
		expect(t.box.rows("SELECT 1 FROM jobs WHERE state='RUNNING'")).toEqual([]);
		expect(await t.sync()).toEqual({ kind: "page", more: false, changes: 1 });
		expect(calls.at(-1)?.request).toMatchObject({ mode: "resync", cursor: "gi1.w.one" });
	});

	it("tries a failed fetch three times, and refused access only once", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(refusal("TRANSIENT"), refusal("TRANSIENT"), answer(1));
		const result = t.bodies.open(t.box.ref(), t.id(1));
		await t.step();
		expect(await t.step()).toEqual({ worked: false, waitMs: 2_000 });
		t.box.clock.advance(2_000);
		await t.step();
		t.box.clock.advance(4_000);
		await t.step();
		expect((await result).kind).toBe("ready");
		t.box.bodyAnswers.push(refusal("AUTH_EXPIRED"));
		expect(await t.open(t.id(2))).toEqual({
			kind: "unavailable",
			reason: "failed",
			error: { code: "AUTH_EXPIRED" },
		});
		expect(t.box.bodyCalls).toHaveLength(4);
	});

	it("tells at once when Gmail can only be asked after the reader has gone", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(refusal("TRANSIENT", 59_999), refusal("TRANSIENT", 60_000));
		const result = t.bodies.open(t.box.ref(), t.id(1));
		await t.step();
		for (const waitMs of [15_000, 15_000, 15_000, 14_999]) t.box.clock.advance(waitMs);
		await t.step();
		expect(await result).toEqual({
			kind: "unavailable",
			reason: "failed",
			error: { code: "TRANSIENT", retryAfterMs: 60_000 },
		});
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("waits for the read budget and goes on by itself", async () => {
		const t = await setup();
		t.box.services.budget.reserve(t.box.f.account.id, "claim", 2_650);
		t.box.bodyAnswers.push(answer(1));
		const result = t.bodies.open(t.box.ref(), t.id(1));
		const { waitMs, worked } = await t.step();
		expect(worked).toBe(false);
		expect(t.box.bodyCalls).toEqual([]);
		t.box.clock.advance(waitMs);
		await t.step();
		expect((await result).kind).toBe("ready");
	});
});

describe("a message on a slow line", () => {
	/** A message that is being fetched, and whose bytes the test sends. */
	async function arriving(ahead = false) {
		const t = await setup();
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		const first = ahead ? undefined : t.bodies.open(t.box.ref(), t.id(1));
		const running = ahead
			? t.bodies.fetch(t.box.ref(), t.id(1), { lane: "background", signal: t.stop.signal })
			: t.step();
		await settle();
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		const { signal } = asked;
		const writer = asked.openRaw();
		const pass = async (ms: number) => {
			for (let left = ms; left > 0; left -= 5_000) {
				t.box.clock.advance(Math.min(left, 5_000));
				await settle();
			}
		};
		const bytes = rawMail("m1", "DYTEST text 1");
		const size = Math.ceil(bytes.length / 12);
		return {
			t,
			first,
			running,
			signal,
			pass,
			send: (piece: number) =>
				writer.write(bytes.subarray(piece * size, (piece + 1) * size), signal),
			sendNothing: () => writer.write(new Uint8Array(), signal),
			async finish() {
				const raw = await writer.commit(signal);
				call.end(reply({ message: { ...mail(1), raw } }, 80));
				await running;
			},
			async refuse() {
				call.end(refusal("TRANSIENT"));
				await running;
			},
		};
	}

	it("goes on for as long as it arrives, and is there for the reader who opens it again", async () => {
		const m = await arriving();
		for (let piece = 0; piece < 6; piece++) {
			await m.pass(44_999);
			await m.send(piece);
		}
		expect(await m.first).toEqual({ kind: "unavailable", reason: "late" });
		const second = m.t.bodies.open(m.t.box.ref(), m.t.id(1));
		for (let piece = 6; piece < 12; piece++) {
			await m.pass(piece === 6 ? 5_000 : 44_999);
			await m.send(piece);
		}
		expect(await second).toEqual({ kind: "unavailable", reason: "late" });
		const third = m.t.bodies.open(m.t.box.ref(), m.t.id(1));
		await m.finish();
		await m.t.step();
		expect((await third).kind).toBe("ready");
		expect(m.t.box.bodyCalls).toHaveLength(1);
		expect(m.t.count("gmail_bodies")).toBe(1);
	});

	it("is given up once nothing has arrived for forty-five seconds", async () => {
		const m = await arriving();
		await m.pass(20_000);
		await m.send(0);
		await m.pass(40_000);
		await m.sendNothing();
		await m.pass(4_999);
		expect(m.signal.aborted).toBe(false);
		await m.pass(1);
		expect(m.signal.aborted).toBe(true);
		await m.refuse();
		expect(m.t.count("content_parsed_messages")).toBe(0);
		m.t.box.bodyAnswers.push(answer(1));
		expect((await m.t.open(m.t.id(1))).kind).toBe("ready");
	});

	it("gets no more than forty-five seconds while nobody has opened it", async () => {
		const m = await arriving(true);
		await m.pass(40_000);
		await m.send(0);
		await m.pass(4_999);
		expect(m.signal.aborted).toBe(false);
		await m.pass(1);
		expect(m.signal.aborted).toBe(true);
		await m.refuse();
	});

	it("is given up after ten minutes, even while it still arrives", async () => {
		const m = await arriving();
		for (let piece = 0; piece < 19; piece++) {
			await m.pass(30_000);
			await m.send(piece % 12);
		}
		await m.pass(29_999);
		expect(m.signal.aborted).toBe(false);
		await m.pass(1);
		expect(m.signal.aborted).toBe(true);
		await m.refuse();
		expect(m.t.count("content_parsed_messages")).toBe(0);
	});

	it("hands on all that its writer is told", async () => {
		const t = await setup();
		const given: unknown[][] = [];
		const store = {
			write: async () => {},
			commit: async (...told: unknown[]) => {
				given.push(told);
				return { ref: newId() };
			},
			abort: async () => {},
		};
		t.box.bodyAnswers.push(async (call) => {
			await call.openRaw().commit(...([call.signal, "DYTEST more"] as unknown as [AbortSignal]));
			return refusal("TRANSIENT");
		});
		await readGmailMessage(t.box.services, t.box.ref(), t.id(1), {
			lane: "body",
			signal: t.stop.signal,
			openRaw: () => store,
		});
		expect(given).toEqual([[expect.any(AbortSignal), "DYTEST more"]]);
	});
});

describe("a fetch that may not be used", () => {
	const saved = async (call: GmailBodyCall): Promise<string> => {
		const done = await answer(1)(call);
		if (done.kind !== "result") throw new Error("DYTEST answer");
		return (done.value as { message: { raw: { ref: string } } }).message.raw.ref;
	};

	it.each([
		["bytes another call saved", async () => ({ raw: { ref: newId() } })],
		["bytes sent inline", async () => ({ raw: { base64: "REVURVNU" } })],
		["another message", async () => ({ providerId: "DYTEST-m2" })],
	])("refuses %s", async (_name, change) => {
		const t = await setup();
		const wrong = async (call: GmailBodyCall): Promise<GmailChannelReply> =>
			reply({ message: { ...mail(1), raw: { ref: await saved(call) }, ...(await change()) } });
		t.box.bodyAnswers.push(wrong);
		void t.bodies.open(t.box.ref(), t.id(1));
		await t.step();
		expect(t.count("content_parsed_messages")).toBe(0);
	});

	it("cannot save a second message with the same call", async () => {
		const t = await setup();
		let second: unknown;
		t.box.bodyAnswers.push(async (call) => {
			const done = await answer(1)(call);
			try {
				call.openRaw();
			} catch (error) {
				second = error;
			}
			return done;
		});
		expect((await t.open(t.id(1))).kind).toBe("ready");
		expect(second).toBeInstanceOf(Error);
		expect(t.count("rawcontent_objects")).toBe(1);
	});

	it.each(["replaced", "removed"])("stores nothing once the account is %s", async (how) => {
		const t = await setup();
		const { f } = t.box;
		const call = held();
		t.box.bodyAnswers.push(call.answer);
		const before = t.box.ref();
		const result = t.bodies.open(before, t.id(1));
		const running = t.step();
		await settle();
		const [asked] = t.box.bodyCalls;
		if (!asked) throw new Error("DYTEST call is missing");
		f.database.write((scope) =>
			f.accounts.replace(
				scope,
				how === "replaced"
					? { ...f.account, alias: "dytest-new" }
					: { ...f.account, status: "disconnecting" },
				f.generation,
			),
		);
		await expect(answer(1)(asked)).rejects.toThrow();
		call.end(refusal("TRANSIENT"));
		await running;
		t.box.clock.advance(1_000);
		expect((await t.step(before)).worked).toBe(true);
		expect(await result).toEqual({ kind: "unavailable", reason: "stale" });
		expect(t.count("content_parsed_messages")).toBe(0);
		expect(t.count("rawcontent_objects")).toBe(0);
	});

	it("reports bytes that are no mail, after three tries", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(body(mail(1), new Uint8Array()));
		const result = t.bodies.open(t.box.ref(), t.id(1));
		for (const ms of [2_000, 4_000, 8_000]) {
			await t.step();
			t.box.clock.advance(ms);
		}
		expect(await result).toEqual({ kind: "unavailable", reason: "unreadable" });
		expect(t.box.bodyCalls).toHaveLength(1);
	});
});

describe("eviction", () => {
	it("creates the shared eviction journal exactly as its owner defines it", () => {
		const file = path.resolve(
			import.meta.dirname,
			"../../src/channels/gmail/sync-migrations/0003_bodies.sql",
		);
		expect(readFileSync(file, "utf8")).toContain(COMMITTED_BODY_EVICTION_JOURNAL_SQL);
	});

	it("drops a body ninety days after it was last opened, and fetches it again on demand", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1), answer(2));
		await t.open(t.id(1));
		await t.open(t.id(2));
		t.box.clock.advance(89 * DAY_MS);
		expect(await t.sweep()).toBe(0);
		expect((await t.bodies.open(t.box.ref(), t.id(2))).kind).toBe("ready");
		t.box.clock.advance(DAY_MS);
		expect(await t.sweep()).toBe(1);
		const ref = t.box.rows<{ id: string }>("SELECT message_id AS id FROM gmail_bodies");
		expect(ref).toEqual([{ id: t.id(2) }]);
		for (const table of ["content_parsed_messages", "rawcontent_objects", "rawcontent_chunks"])
			expect([table, t.count(table)]).toEqual([table, 1]);
		expect(t.count("committed_body_evictions")).toBe(0);
		expect(t.search("text 1")).toEqual([]);
		expect(t.search("text 2")).toHaveLength(1);
		expect(t.box.messages()).toHaveLength(3);
		expect(t.heads()).toEqual([
			{ id: t.id(1), subject: "m1", sender: "sender@draftyak.example", text: 0 },
		]);
	});

	it("has room for ninety days with forty newsletters each", async () => {
		const t = await setup();
		const offer = `<tr><td style="padding:0 24px;font:14px Arial,Helvetica,sans-serif;color:#333">\
<a href="https://news.draftyak.example/c?utm_source=mail&amp;utm_medium=email" style="color:#1a73e8">\
DYTEST offer</a> until Sunday</td></tr>\r\n`;
		const html = `<table>${offer.repeat(60_000 / offer.length)}</table>`;
		const raw = Buffer.from(rawMail("m1", html)).toString().replace("text/plain", "text/html");
		t.box.bodyAnswers.push(body(mail(1), Buffer.from(raw)));
		expect((await t.open(t.id(1))).kind).toBe("ready");
		const [stored] = t.box.rows<{ bytes: number }>(
			"SELECT length(CAST(parsed_json AS BLOB)) AS bytes FROM content_parsed_messages",
		);
		expect((stored?.bytes ?? Infinity) * 40 * 90).toBeLessThan(MAX_PARSED_ACCOUNT_BYTES);
	});

	it("keeps bodies for as long as it is configured to, and fetches them again after that", async () => {
		const t = await setup({ keepDays: 7 });
		t.box.bodyAnswers.push(answer(1), answer(1, "DYTEST fresh"));
		await t.open(t.id(1));
		t.box.clock.advance(7 * DAY_MS);
		expect(await t.sweep()).toBe(1);
		expect(t.count("content_parsed_messages")).toBe(0);
		const again = await t.open(t.id(1));
		expect(JSON.stringify(again)).toContain("DYTEST fresh");
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("keeps the mail that a reply answers until the reply is no longer open", async () => {
		const t = await setup({ keepDays: 7 });
		t.box.bodyAnswers.push(answer(1), answer(2));
		await t.open(t.id(1));
		await t.open(t.id(2));
		const reply = t.replyTo(t.id(1));
		t.box.clock.advance(7 * DAY_MS);
		expect(await t.sweep()).toBe(1);
		expect(t.kept()).toEqual([t.id(1)]);
		expect((await t.bodies.open(t.box.ref(), t.id(1))).kind).toBe("ready");
		t.box.clock.advance(8 * DAY_MS);
		expect(await t.sweep()).toBe(0);
		reply.discard();
		t.box.clock.advance(3_600_000);
		expect(await t.sweep()).toBe(1);
		expect(t.count("content_parsed_messages")).toBe(0);
		expect(t.box.bodyCalls).toHaveLength(2);
	});

	it("goes on beside a reply whose stored link is damaged", async () => {
		const t = await setup({ keepDays: 7 });
		t.box.bodyAnswers.push(answer(1), answer(2));
		await t.open(t.id(1));
		await t.open(t.id(2));
		const { draftId } = t.replyTo(t.id(1));
		t.replyTo(t.id(2));
		const damaged = `{"source":{"messageId":"${t.id(1)}"`;
		t.box.f.store.write((sql) => {
			sql.run("DELETE FROM native_reply_sources WHERE draft_id=?", [draftId]);
			sql.run(
				"INSERT INTO native_reply_sources(draft_id,initial_rev,payload,mac) VALUES(?,1,?,?)",
				[draftId, damaged, "0".repeat(64)],
			);
		});
		t.box.clock.advance(7 * DAY_MS);
		expect(await t.sweep()).toBe(1);
		expect(t.kept()).toEqual([t.id(2)]);
	});

	it("takes a large body away in bounded steps that a restart and an opening both survive", async () => {
		const t = await setup({ keepDays: 7 });
		const large = rawMail("m1", "DYTEST large\r\n".repeat(700_000));
		t.box.bodyAnswers.push(body(mail(1), large), answer(1, "DYTEST again"));
		expect((await t.open(t.id(1))).kind).toBe("ready");
		const chunks = t.count("rawcontent_chunks") ?? 0;
		expect(chunks).toBeGreaterThan(128);
		t.box.clock.advance(7 * DAY_MS);
		expect(t.bodies.evict(t.box.ref())).toBe(true);
		expect(t.count("content_parsed_messages")).toBe(0);
		expect(t.count("rawcontent_chunks")).toBe(chunks - 64);
		await t.restart();
		expect((await t.open(t.id(1))).kind).toBe("ready");
		expect(t.box.bodyCalls).toHaveLength(2);
		expect(t.count("rawcontent_objects")).toBe(1);
		expect(t.count("rawcontent_chunks")).toBe(1);
	});

	it("makes room in a full store for new mail and for an opened body", async () => {
		const others = Array.from({ length: 14 }, (_, n) => mail(n + 4));
		const t = await setup({ changes: [mail(1), mail(2), mail(3), ...others] });
		t.box.bodyAnswers.push(answer(1), answer(2), answer(3), answer(2));
		const [first, second, third] = [t.id(1), t.id(2), t.id(3)];
		await t.open(first);
		await t.open(second);
		t.box.clock.advance(3_600_000);
		await t.open(first);
		for (const [n] of others.entries()) t.fill(t.id(n + 4));
		t.fill(first, LARGEST.slice(100));
		t.fill(second);
		t.box.clock.advance(1);
		expect(await t.ahead(3)).toEqual({ kind: "wait", waitMs: 0 });
		expect((await t.ahead(3)).kind).toBe("ready");
		expect(t.kept().toSorted()).toEqual([first, third].toSorted());
		t.fill(third, LARGEST.slice(50));
		t.box.clock.advance(3_600_000);
		const result = t.bodies.open(t.box.ref(), second);
		await t.step();
		await t.step();
		expect((await result).kind).toBe("ready");
		expect(t.kept().toSorted()).toEqual([second, third].toSorted());
		expect(t.box.bodyCalls).toHaveLength(4);
		expect(t.count("content_parsed_messages")).toBe(16);
	}, 120_000);

	it("gives the mail of an open reply away last in a full store, and never before its send", async () => {
		const read = [1, 2, 3, 4, 5, 6, 7, 8];
		const others = Array.from({ length: 13 }, (_, n) => n + 9);
		const t = await setup({ changes: [...read, ...others].map((n) => mail(n)) });
		t.box.bodyAnswers.push(...read.map((n) => answer(n)));
		for (const n of [1, 2, 3]) {
			await t.open(t.id(n));
			t.box.clock.advance(1);
		}
		t.replyTo(t.id(1)).send("SCHEDULED");
		t.replyTo(t.id(2));
		t.fill(t.id(1), LARGEST.slice(100));
		for (const n of [2, 3, ...others]) t.fill(t.id(n));
		/** Fetches one more message into the full store, and tells what is there afterwards. */
		const add = async (provider: number) => {
			const first = await t.ahead(provider);
			const last = first.kind === "wait" ? await t.ahead(provider) : first;
			return [last.kind, t.kept().toSorted()];
		};
		const ids = (...providers: number[]) => providers.map((n) => t.id(n)).toSorted();
		expect(await add(4)).toEqual(["ready", ids(1, 2, 4)]);
		t.fill(t.id(4));
		// Nobody has opened these for ninety days. One of them waits for its send.
		const old = ids(1, 2);
		t.box.f.store.write((sql) =>
			sql.run("UPDATE gmail_bodies SET accessed_at=accessed_at-? WHERE message_id IN (?,?)", [
				90 * DAY_MS,
				...old,
			]),
		);
		expect(await add(5)).toEqual(["ready", ids(1, 4, 5)]);
		t.replyTo(t.id(5)).send("PENDING_APPROVAL");
		t.fill(t.id(5));
		expect(await add(6)).toEqual(["ready", ids(1, 5, 6)]);
		t.replyTo(t.id(6));
		t.fill(t.id(6));
		expect(await add(7)).toEqual(["ready", ids(1, 5, 7)]);
		t.replyTo(t.id(7)).send("RETRY_WAIT");
		t.fill(t.id(7));
		expect(await add(8)).toEqual(["unavailable", ids(1, 5, 7, 8)]);
	}, 120_000);

	it("clears what it left of large bodies before the next message, not an hour later", async () => {
		const others = Array.from({ length: 14 }, (_, n) => mail(n + 5));
		const t = await setup({ changes: [mail(1), mail(2), mail(3), mail(4), ...others] });
		expect(await t.sweep()).toBe(0);
		// More than one step removes, so each of these is still on its way out afterwards.
		const large = rawMail("large", "DYTEST large\r\n".repeat(400_000));
		t.box.bodyAnswers.push(body(mail(1), large), body(mail(2), large), answer(3), answer(4));
		for (const n of [1, 2]) expect((await t.open(t.id(n))).kind).toBe("ready");
		for (const n of [1, 2, ...others.keys().map((index) => index + 5)]) t.fill(t.id(n));
		const leaving = () =>
			t.box.rows("SELECT id FROM rawcontent_objects WHERE state='discarding'").length;
		expect(await t.ahead(3)).toEqual({ kind: "wait", waitMs: 0 });
		expect([(await t.ahead(3)).kind, leaving()]).toEqual(["ready", 2]);
		expect([(await t.ahead(4)).kind, leaving()]).toEqual(["ready", 1]);
		expect(t.box.bodyCalls).toHaveLength(4);
	}, 120_000);

	it("asks nothing of Gmail while the answer couldn't be saved", async () => {
		const t = await setup();
		const { raw } = bodyStores(t.box);
		// What an ended process leaves of two downloads. It expires after a minute.
		for (let n = 0; n < 2; n++) t.box.f.database.write((scope) => raw.begin(scope, t.box.ref()));
		expect(await t.ahead(1)).toEqual({ kind: "wait", waitMs: 1_000 });
		expect(t.box.bodyCalls).toEqual([]);
		t.box.clock.advance(RAW_CONTENT_STAGING_MS);
		t.box.bodyAnswers.push(answer(1));
		expect((await t.ahead(1)).kind).toBe("ready");
		expect(t.count("rawcontent_objects")).toBe(2);
	});

	it("clears the bytes of messages that are gone", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1));
		await t.open(t.id(1));
		t.box.answers.push(
			reply(page("gh1.p.110", [{ kind: "email.deleted", providerId: "DYTEST-m1" }])),
		);
		await t.sync();
		expect(t.count("rawcontent_objects")).toBe(1);
		await t.sweep();
		for (const table of ["gmail_bodies", "rawcontent_objects", "rawcontent_chunks"])
			expect([table, t.count(table)]).toEqual([table, 0]);
	});

	it("clears the text and bytes that an earlier copy of the mailbox left", async () => {
		const t = await setup();
		t.box.bodyAnswers.push(answer(1));
		await t.open(t.id(1));
		expect(t.search("text 1")).toHaveLength(1);
		const { f } = t.box;
		f.generation = f.database.write((scope) =>
			f.accounts.replace(scope, f.account, f.generation),
		).generation;
		// Earlier versions of the hub stored a mailbox anew after each sign-in.
		f.store.write((sql) =>
			sql.run(
				`INSERT INTO content_checkpoints(account_id,generation,user_id,plugin_instance_id,mode,cursor,revision)
 SELECT account_id,generation+1,user_id,plugin_instance_id,mode,cursor,revision FROM content_checkpoints`,
			),
		);
		await t.sweep();
		for (const table of [
			"gmail_bodies",
			"content_parsed_messages",
			"rawcontent_objects",
			"rawcontent_chunks",
		])
			expect([table, t.count(table)]).toEqual([table, 0]);
		expect(t.search("text 1")).toEqual([]);
		expect(t.count("content_messages")).toBe(3);
	});

	it("looks for idle bodies once an hour", async () => {
		const t = await setup({ keepDays: 1 });
		t.box.bodyAnswers.push(answer(1));
		await t.open(t.id(1));
		t.box.clock.advance(DAY_MS - 1_800_000);
		expect(await t.sweep()).toBe(0);
		t.box.clock.advance(1_800_000);
		expect(await t.sweep()).toBe(0);
		t.box.clock.advance(1_800_000);
		expect(await t.sweep()).toBe(1);
	});
});
