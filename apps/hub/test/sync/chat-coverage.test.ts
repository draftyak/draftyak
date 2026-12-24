import { readFileSync } from "node:fs";
import path from "node:path";
import type { ChatMessageChange, NormalizedChange } from "@draftyak/protocol/normalized-change";
import Database from "better-sqlite3-multiple-ciphers";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/kernel/ids.ts";
import {
	CHAT_CONTENT_MIGRATIONS,
	CHAT_THREAD_MESSAGES,
	type ChatApplyResult,
	type ChatCoverage,
	type ChatCoverageGap,
	type ChatCoverageReason,
	NativeChatError,
	type NativeChatThread,
	type PreparedChatPage,
	prepareChatPage,
	type SeenThreadPage,
} from "../../src/sync/chat-store.ts";
import { type ChatStoreFixture, chatStoreFixture } from "./chat-store-fixture.ts";

const CHANNEL = "C_DYTEST";
const GAPS = ["reconnect-gap", "token-changed", "disconnected", "page-refused"] as const;
const ts = (index: number): string => `1700000000.${String(index + 1).padStart(6, "0")}`;
const unknown = (reason: ChatCoverageReason): ChatCoverage => ({ state: "unknown", reason });
const complete = (count: number, through = count - 1): ChatCoverage => ({
	state: "complete",
	through: ts(through),
	count,
});
const UNPROVEN = unknown("provider-history-unproven");

function message(
	index: number,
	overrides: Partial<ChatMessageChange> = {},
	parent = 0,
): ChatMessageChange {
	return {
		kind: "chat.message",
		channelId: CHANNEL,
		ts: ts(index),
		...(index === parent ? {} : { threadTs: ts(parent) }),
		sentAt: 1_700_000_000_000 + index,
		author: { kind: "user", id: "U_DYTEST" },
		text: `DYTEST message ${index}`,
		...overrides,
	};
}
const messages = (...indexes: number[]): ChatMessageChange[] => indexes.map((at) => message(at));
const deleted = (index: number): NormalizedChange => ({
	kind: "chat.deleted",
	channelId: CHANNEL,
	ts: ts(index),
});

/** What the hub's own connection saw of one thread answer. */
function answer(
	indexes: readonly number[],
	overrides: Partial<SeenThreadPage> = {},
	parent = 0,
): SeenThreadPage {
	return {
		channelId: CHANNEL,
		threadTs: ts(parent),
		oldest: null,
		latest: null,
		cursor: null,
		next: null,
		hasMore: (overrides.next ?? null) !== null,
		limited: false,
		messages: indexes.map((at) => ({ ts: ts(at), threadTs: ts(parent) })),
		...overrides,
	};
}

function hubOf(
	fixture: ChatStoreFixture,
	{ database, chat, queue } = fixture.initial,
	ref = fixture.ref,
) {
	const prepare = (
		changes: readonly NormalizedChange[],
		seen?: SeenThreadPage | null,
		extra = {},
	): PreparedChatPage => {
		const now = database.write((scope) => chat.checkpoint(scope, ref));
		const position = { expectedCursor: now.cursor, expectedRevision: now.revision };
		const cursor = `page-${now.revision + 1}`;
		return prepareChatPage({ ...ref, ...position, cursor, changes, ...extra }, seen);
	};
	const store = (page: PreparedChatPage): ChatApplyResult => {
		const lease = database.write((scope) => {
			const job = queue.enqueue(scope, {
				id: newId(),
				accountId: ref.accountId,
				ownerId: fixture.account.account.userId,
				kind: "sync",
				refId: ref.pluginInstanceId,
			});
			const claimed = queue.claim(scope, ref.accountId, job.id);
			if (!claimed) throw new Error("DYTEST sync job was not claimable");
			return claimed;
		});
		try {
			return database.write((scope) => {
				const result = chat.applyPage(scope, lease, page);
				queue.complete(scope, result.lease);
				return result;
			});
		} catch (error) {
			database.write((scope) => queue.cancel(scope, lease.job.id));
			throw error;
		}
	};
	const thread = (parent = 0): NativeChatThread =>
		database.write((scope) =>
			chat.readThread(scope, ref, { channelId: CHANNEL, threadTs: ts(parent) }),
		);
	return {
		prepare,
		store,
		thread,
		apply: (changes: readonly NormalizedChange[], seen?: SeenThreadPage) =>
			store(prepare(changes, seen)),
		coverage: (parent?: number) => thread(parent).coverage,
		reset: (reason: ChatCoverageGap) =>
			database.write((scope) => chat.resetCoverage(scope, ref, reason)),
	};
}
type Hub = ReturnType<typeof hubOf>;

async function withFixture(work: (fixture: ChatStoreFixture) => void | Promise<void>) {
	const fixture = await chatStoreFixture();
	try {
		await work(fixture);
	} finally {
		await fixture.close();
	}
}
/** A hub whose account has stored its first page. */
const withHub = (work: (hub: Hub, fixture: ChatStoreFixture) => void | Promise<void>) =>
	withFixture((fixture) => {
		const hub = hubOf(fixture);
		hub.apply([]);
		return work(hub, fixture);
	});

describe("thread coverage", () => {
	it("calls a thread complete once the hub saw all of its pages and holds every message", async () => {
		await withHub((hub) => {
			hub.apply(messages(0, 1, 2), answer([0, 1, 2], { next: "next-1" }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			// Slack may list the parent again on each page.
			hub.apply(messages(0, 3), answer([0, 3], { cursor: "next-1", next: "next-2" }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			hub.apply(messages(4), answer([4], { cursor: "next-2" }));
			const thread = hub.thread();
			expect(thread.coverage).toEqual(complete(5));
			expect(thread.messages.map((item) => item.ts)).toEqual([0, 1, 2, 3, 4].map(ts));
			expect(Object.isFrozen(thread.coverage)).toBe(true);
		});
	});

	it("announces a thread whose coverage changed though its messages didn't", async () => {
		await withHub((hub) => {
			hub.apply(messages(0, 1));
			const read = hub.apply([], answer([0, 1]));
			expect(read.changedMessageIds).toEqual([]);
			expect(read.changedConversationIds).toEqual([hub.thread().conversationId]);
			expect(hub.coverage()).toEqual(complete(2));
			expect(hub.apply([], answer([0, 1])).changedConversationIds).toEqual([]);
		});
	});

	it("never calls a thread complete on a plugin's word", async () => {
		await withHub((hub) => {
			const all = [message(0), message(1, { sentAt: 1_800_000_000_000 }), message(2)];
			hub.apply(all);
			expect(hub.coverage()).toEqual(UNPROVEN);
			for (const claim of [
				{ coverage: complete(3) },
				{ seen: answer([0, 1, 2]) },
				{ continuation: { state: "complete" } },
			])
				expect(() => hub.prepare(all, null, claim)).toThrow(NativeChatError);
			// The plugin stops after the first page and says that it was the last one.
			hub.apply(all, answer([0, 1, 2], { next: "next-1" }));
			hub.apply(all);
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			// It leaves out a message that the hub saw.
			hub.apply(all, answer([0, 1, 2, 3]));
			expect(hub.coverage()).toEqual(unknown("message-missing"));
			// It adds one that Slack never listed.
			hub.apply(messages(3, 4), answer([0, 1, 2, 3]));
			expect(hub.coverage()).toEqual(unknown("message-unconfirmed"));
			// It dated an older reply last.
			hub.apply([deleted(4)]);
			expect(hub.thread().messages.at(-1)?.ts).toBe(ts(1));
			expect(hub.coverage()).toEqual(complete(4));
		});
	});

	it("doesn't let a plugin pass off a reply as a thread of its own", async () => {
		await withHub((hub) => {
			hub.apply([message(3, {}, 3)], answer([], { messages: [{ ts: ts(3), threadTs: ts(0) }] }, 3));
			expect(hub.thread(3)).toMatchObject({
				availability: "available",
				coverage: unknown("parent-mismatch"),
			});
			// A message nobody replied to has no parent in Slack's answer.
			hub.apply([message(5, {}, 5)], answer([], { messages: [{ ts: ts(5), threadTs: null }] }, 5));
			expect(hub.coverage(5)).toEqual(complete(1, 5));
		});
	});

	it("doesn't count an interrupted read or a page that doesn't continue it", async () => {
		await withHub((hub) => {
			hub.apply(messages(0));
			hub.apply([], answer([0], { cursor: "next-1" }));
			expect(hub.coverage()).toEqual(UNPROVEN);
			hub.apply([], answer([0], { next: "next-1" }));
			// The page at next-1 is left out, so the hub can't know that it lacks two messages.
			hub.apply(messages(3), answer([3], { cursor: "next-2" }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			hub.apply(messages(1, 2), answer([1, 2], { cursor: "next-1", next: "next-2" }));
			hub.apply([], answer([3], { cursor: "next-2" }));
			expect(hub.coverage()).toEqual(complete(4));
			hub.apply([], answer([0], { next: "next-1" }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			hub.apply([], answer([1, 2, 3], { cursor: "next-1" }));
			hub.apply([], answer([3], { cursor: "next-2" }));
			expect(hub.coverage()).toEqual(complete(4));
			// Slack lists a reply that the finished read didn't, and the plugin doesn't report it.
			hub.apply([], answer([3, 4], { cursor: "next-2" }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			// Slack now says that more follows the end of a finished read. Its earlier pages always say so.
			for (const [middle, last, later] of [
				[[1, 2], [3], answer([3], { cursor: "next-2", hasMore: true })],
				[[1, 2], [3], answer([0], { cursor: "next-2", next: "next-3", hasMore: false })],
				[[1, 2, 3], [], answer([], { cursor: "next-2", limited: true })],
				[[1, 2], [3], answer([2, 3], { cursor: "other-1", next: "other-2" })],
			] as const) {
				const repeated = answer(middle, { cursor: "next-1", next: "next-2" });
				hub.apply([], answer([0], { next: "next-1" }));
				hub.apply([], repeated);
				hub.apply([], answer(last, { cursor: "next-2" }));
				hub.apply([], repeated);
				expect(hub.coverage()).toEqual(complete(4));
				hub.apply([], later);
				expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			}
			hub.apply([], answer([0, 1, 2, 3]));
			hub.apply([], answer([3], { cursor: "next-2", hasMore: true }));
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
		});
	});

	it("stays unfinished while a page is refused, until that same page is accepted", async () => {
		await withHub((hub) => {
			const last = answer([1], { cursor: "next-1" });
			hub.apply(messages(0), answer([0], { next: "next-1" }));
			// Other text without a newer edit has no order, so the store refuses the page.
			const conflict = [message(0, { text: "DYTEST other text" }), message(1)];
			expect(() => hub.apply(conflict, last)).toThrow(NativeChatError);
			expect(hub.coverage()).toEqual(unknown("read-unfinished"));
			hub.apply(messages(1), last);
			expect(hub.coverage()).toEqual(complete(2));
		});
	});

	it("covers a message that arrives during the read only when a page listed it", async () => {
		await withHub((hub) => {
			hub.apply(messages(0, 1), answer([0, 1], { next: "next-1" }));
			hub.apply(messages(3));
			hub.apply(messages(2), answer([2, 3], { cursor: "next-1" }));
			expect(hub.coverage()).toEqual(complete(4));
			hub.apply([], answer([0, 1], { next: "next-1" }));
			hub.apply(messages(4));
			hub.apply([], answer([2, 3], { cursor: "next-1" }));
			expect(hub.coverage()).toEqual(unknown("message-unconfirmed"));
			hub.apply([], answer([0, 1, 2, 3, 4]));
			expect(hub.coverage()).toEqual(complete(5));
		});
	});

	it("keeps the state on an edit and drops it when a reply comes, goes or moves", async () => {
		await withHub((hub) => {
			const edited = { text: "DYTEST edited", editedAt: 1_700_000_001_000 };
			hub.apply(messages(0, 1, 2, 3), answer([0, 1, 2, 3]));
			hub.apply([message(1, edited)]);
			expect(hub.coverage()).toEqual(complete(4));
			hub.apply([deleted(3)]);
			expect(hub.coverage()).toEqual(unknown("message-missing"));
			hub.apply([], answer([0, 1, 2]));
			expect(hub.coverage()).toEqual(complete(3));
			hub.apply([deleted(1), message(4)]);
			expect(hub.coverage()).toEqual(unknown("message-missing"));
			hub.apply([], answer([0, 2, 4]));
			expect(hub.coverage()).toEqual(complete(3, 4));
			hub.apply([message(8, {}, 8)], answer([8], {}, 8));
			hub.apply([message(4, edited, 8)]);
			expect(hub.coverage()).toEqual(unknown("message-missing"));
			expect(hub.coverage(8)).toEqual(unknown("message-unconfirmed"));
		});
	});

	it("never calls a thread complete without its parent", async () => {
		await withHub((hub) => {
			hub.apply(messages(0, 1), answer([0, 1]));
			hub.apply([deleted(0)]);
			const gone = { availability: "withheld", messages: [], coverage: unknown("parent-deleted") };
			expect(hub.thread()).toMatchObject(gone);
			hub.apply(messages(0, 1), answer([0, 1]));
			expect(hub.thread()).toMatchObject(gone);
			for (const listed of [[8, 9], []]) {
				hub.apply([message(9, {}, 8)], answer(listed, {}, 8));
				expect(hub.thread(8)).toMatchObject({
					availability: "withheld",
					coverage: unknown("message-missing"),
				});
			}
		});
	});

	it("doesn't count a read that Slack cut short or that was limited in time", async () => {
		await withHub((hub, { clock }) => {
			// A year ahead on a slow clock can still be before Slack's newest message.
			const ahead = `${Math.floor(clock.wall / 1000) + 366 * 86_400}.000000`;
			hub.apply(messages(0, 1));
			for (const [limits, coverage] of [
				[{ hasMore: true }, unknown("page-cut")],
				[{ limited: true, next: "next-1" }, unknown("page-cut")],
				[{ oldest: ts(0) }, unknown("read-limited")],
				[{ latest: ahead }, unknown("read-limited")],
				[{ oldest: "1699999999.999", latest: "4102444800.000000" }, complete(2)],
			] as const) {
				hub.apply([], answer([0, 1], limits));
				expect(hub.coverage()).toEqual(coverage);
			}
			hub.apply([], answer([0], { next: "next-1" }));
			hub.apply([], answer([1], { cursor: "next-1", latest: ahead }));
			expect(hub.coverage()).toEqual(unknown("read-limited"));
		});
	});

	it("refuses an odd time and anything but plain data in what the hub saw", async () => {
		await withHub((hub) => {
			const rows = [{ ts: ts(0), threadTs: null }];
			for (const odd of [
				// The plugin writes the request, and Slack may read these as an earlier end.
				...["1700000000.000001e9", "Infinity", "0xffffffffff"].map((latest) => ({ latest })),
				{ messages: [{ ts: "DYTEST", threadTs: null }] },
				{ messages: new Proxy(rows, {}) },
				{ hasMore: null },
				{ limited: null },
				{ complete: true },
			])
				expect(() => hub.prepare([], Object.assign(answer([0]), odd))).toThrow(NativeChatError);
		});
	});

	it("doesn't count a thread that is longer than the hub reads", async () => {
		await withHub((hub) => {
			const most = Array.from({ length: CHAT_THREAD_MESSAGES }, (_, at) => at);
			hub.apply(messages(...most), answer(most));
			expect(hub.coverage()).toEqual(complete(CHAT_THREAD_MESSAGES));
			hub.apply(messages(CHAT_THREAD_MESSAGES));
			expect(hub.thread()).toMatchObject({
				availability: "truncated",
				coverage: unknown("thread-too-long"),
			});
			hub.apply([], answer([...most, CHAT_THREAD_MESSAGES]));
			hub.apply([deleted(CHAT_THREAD_MESSAGES)]);
			expect(hub.coverage()).toEqual(unknown("thread-too-long"));
			hub.apply([], answer(most));
			expect(hub.coverage()).toEqual(complete(CHAT_THREAD_MESSAGES));
		});
	});

	it("starts every read over after a gap, a new token, a disconnect or a page it gave up", async () => {
		await withHub((hub, { initial }) => {
			hub.apply([message(20, {}, 20)]);
			for (const reason of GAPS) {
				hub.apply(messages(0, 1), answer([0, 1]));
				hub.apply([message(10, {}, 10)], answer([10], { next: "next-1" }, 10));
				expect(hub.coverage()).toEqual(complete(2));
				// Slack answered this one before the gap; the hub stores it after.
				const early = hub.prepare([], answer([0, 1]));
				hub.reset(reason);
				const [thread, unfinished] = [hub.thread(), hub.thread(10)];
				expect(thread.threadRevision).toBe(thread.checkpoint.revision);
				const event = initial.database.write((scope) =>
					initial.database
						.sql(scope)
						.get<{ kind: string; ids: string }>(
							"SELECT kind,ids FROM main.events ORDER BY seq DESC LIMIT 1",
						),
				);
				expect(event?.kind).toBe("threads.changed");
				expect(JSON.parse(event?.ids ?? "").toSorted()).toEqual(
					[thread.conversationId, unfinished.conversationId].toSorted(),
				);
				expect(() => hub.store(early)).toThrow(NativeChatError);
				hub.apply([message(11, {}, 10)], answer([11], { cursor: "next-1" }, 10));
				expect([0, 10, 20].map((parent) => hub.coverage(parent))).toEqual([
					unknown(reason),
					unknown(reason),
					UNPROVEN,
				]);
			}
			hub.apply([], answer([0, 1]));
			expect(() => hub.reset("DYTEST" as ChatCoverageGap)).toThrow(NativeChatError);
			expect(hub.coverage()).toEqual(complete(2));
		});
	});

	it("doesn't count a read on the account's first page, where a gap leaves no mark", async () => {
		await withFixture((fixture) => {
			const hub = hubOf(fixture);
			const early = hub.prepare(messages(0), answer([0]));
			hub.reset("reconnect-gap");
			hub.store(early);
			expect(hub.coverage()).toEqual(UNPROVEN);
			hub.apply([], answer([0]));
			expect(hub.coverage()).toEqual(complete(1));
		});
	});

	it("keeps the reads of two accounts apart", async () => {
		await withHub((hub, fixture) => {
			const { database, accounts } = fixture.initial;
			const { account, generation } = database.write((scope) =>
				accounts.create(scope, {
					...fixture.account.account,
					id: newId(),
					pluginInstanceId: newId(),
					alias: "dytest-chat-other",
				}),
			);
			const { id: accountId, pluginInstanceId } = account;
			const ref = { ...fixture.ref, accountId, pluginInstanceId, generation };
			const other = hubOf(fixture, fixture.initial, ref);
			other.apply(messages(0));
			hub.apply(messages(0), answer([0]));
			expect(other.coverage()).toEqual(UNPROVEN);
			other.apply([], answer([0]));
			other.reset("disconnected");
			expect(other.coverage()).toEqual(unknown("disconnected"));
			expect(hub.coverage()).toEqual(complete(1));
		});
	});

	it("carries nothing into a new account generation and shows nothing while disconnecting", async () => {
		await withHub((hub, fixture) => {
			const { database, accounts } = fixture.initial;
			const change = (update: object, generation: number) =>
				database.write((scope) =>
					accounts.replace(scope, { ...fixture.account.account, ...update }, generation),
				).generation;
			hub.apply(messages(0), answer([0]));
			expect(hub.coverage()).toEqual(complete(1));
			const generation = change({ alias: "dytest-chat-2" }, fixture.ref.generation);
			expect(() => hub.thread()).toThrow(NativeChatError);
			const later = hubOf(fixture, fixture.initial, { ...fixture.ref, generation });
			expect(later.thread()).toMatchObject({ availability: "missing", coverage: UNPROVEN });
			later.apply(messages(0));
			expect(later.coverage()).toEqual(UNPROVEN);
			later.apply([], answer([0]));
			expect(later.coverage()).toEqual(complete(1));
			change({ alias: "dytest-chat-2", status: "disconnecting" }, generation);
			expect(() => later.thread()).toThrow(NativeChatError);
		});
	});

	it("keeps the state in the database and drops it when a stored message is removed", async () => {
		await withHub(async (hub, fixture) => {
			hub.apply(messages(0, 1), answer([0, 1]));
			const reopened = await fixture.reopen();
			const later = hubOf(fixture, reopened);
			expect(later.coverage()).toEqual(complete(2));
			const run = (sql: string) =>
				reopened.database.write((scope) => reopened.database.sql(scope).run(sql));
			run(`DELETE FROM main.chatcontent_messages WHERE ts='${ts(1)}'`);
			expect(later.coverage()).toEqual(unknown("message-missing"));
			run("UPDATE main.chatcontent_threads SET coverage_json='{}'");
			expect(() => later.thread()).toThrow(NativeChatError);
		});
	});

	it("leaves threads from before this version without a read", () => {
		const db = new Database(":memory:");
		const migrate = (name: string) =>
			db.exec(readFileSync(path.join(CHAT_CONTENT_MIGRATIONS, name), "utf8"));
		migrate("0001_chat.sql");
		db.prepare("INSERT INTO chatcontent_threads VALUES(?,?,1,?,?,?,1)").run(
			...[newId(), newId(), newId(), CHANNEL, ts(0)],
		);
		migrate("0002_coverage.sql");
		const rows = db.prepare("SELECT coverage_json FROM chatcontent_threads").all();
		db.close();
		expect(rows).toEqual([{ coverage_json: null }]);
	});

	it("never says complete while it holds other messages than Slack's thread", async () => {
		await withHub((hub) => {
			let state = 20_261_224;
			const pick = (limit: number): number => {
				state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
				return Math.floor((state / 2 ** 32) * limit);
			};
			const slack = new Set([0]);
			const reached = new Map<string, number>();
			let newest = 0,
				connected = true,
				cursor: string | null = null,
				late: { page: PreparedChatPage; next: string | null } | undefined;
			const event = (change: NormalizedChange): void => {
				if (connected) hub.apply([change]);
			};
			hub.apply(messages(0));
			for (let step = 0; step < 500; step++) {
				const action = pick(10);
				if (action === 0) {
					slack.add(++newest);
					event(message(newest));
				} else if (action === 1 && slack.size > 3) {
					const gone = [...slack][1 + pick(slack.size - 1)] as number;
					slack.delete(gone);
					event(deleted(gone));
				} else if (action === 2 && pick(3) === 0) {
					connected = !connected;
					hub.reset(connected ? "reconnect-gap" : "disconnected");
					if (connected)
						hub.apply(
							hub
								.thread()
								.messages.map((item) => Number(item.ts.slice(-6)) - 1)
								.filter((at) => !slack.has(at))
								.map(deleted),
						);
				} else if (action === 3 && late) {
					try {
						hub.store(late.page);
						cursor = late.next;
					} catch (error) {
						expect(error).toBeInstanceOf(NativeChatError);
						cursor = null;
					}
					late = undefined;
				} else if (action > 3) {
					if (pick(12) === 0) cursor = pick(2) === 0 ? null : `after-${pick(newest + 1)}`;
					const from: number = cursor === null ? -1 : Number(cursor.slice(6));
					const rest = [...slack].filter((at) => at > from).toSorted((a, b) => a - b);
					const listed = rest.slice(0, 3);
					const next: string | null = rest.length > 3 ? `after-${listed.at(-1)}` : null;
					const page = hub.prepare(
						messages(...listed.filter(() => pick(20) !== 0)),
						answer(listed, { cursor, next }),
					);
					if (pick(4) === 0) late = { page, next };
					else {
						hub.store(page);
						cursor = next;
					}
				}
				const { coverage, messages: held } = hub.thread();
				const label = coverage.state === "complete" ? "complete" : coverage.reason;
				reached.set(label, (reached.get(label) ?? 0) + 1);
				if (!connected || coverage.state !== "complete") continue;
				const now = [...slack].toSorted((a, b) => a - b).map(ts);
				expect(held.map((item) => item.ts)).toEqual(now);
				expect(coverage).toEqual({ state: "complete", through: now.at(-1), count: now.length });
			}
			expect(reached.get("complete")).toBeGreaterThan(50);
			for (const reason of ["read-unfinished", "message-missing", "message-unconfirmed"])
				expect(reached.get(reason)).toBeGreaterThan(5);
			expect(reached.get("reconnect-gap")).toBeGreaterThan(0);
		});
	});
});
