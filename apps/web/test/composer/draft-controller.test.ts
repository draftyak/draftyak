import { ApiClientError, type ApiClientErrorCode } from "@draftyak/client";
import type { DraftContent, DraftRevision } from "@draftyak/protocol/entities/draft";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ACCOUNT,
	answerReading,
	CONVERSATION,
	closeHarnesses,
	content,
	current,
	DRAFT,
	draft,
	editorText,
	type Harness,
	harness,
	id,
	OTHER_CONVERSATION,
	OTHER_DRAFT,
	opened,
	press,
	proposal,
	putOnScreen,
	ready,
	revision,
	sent,
	settled,
} from "./draft-fixtures.ts";

const revs = (rows: readonly DraftRevision[]): number[] => rows.map(({ rev }) => rev);
const range = (from: number, to: number): DraftRevision[] =>
	Array.from({ length: to - from + 1 }, (_, index) => revision(from + index));
const page = (rows: readonly DraftRevision[], nextAfterRev: number | null = null) => ({
	draftId: DRAFT,
	revisions: rows,
	nextAfterRev,
});
const refetch = (h: Harness, signal = new AbortController().signal): Promise<void> =>
	h.controller.refetch(signal);

afterEach(closeHarnesses);

describe("opening a draft", () => {
	it("reads the newest open draft of the conversation and freezes what it shows", async () => {
		const h = harness();
		expect(h.controller.getSnapshot().status).toBe("none");
		expect(h.calls).toEqual([]);
		h.controller.open(ACCOUNT, CONVERSATION);
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "loading",
			accountId: ACCOUNT,
			conversationId: CONVERSATION,
		});
		await answerReading(h, {
			current: current(2),
			drafts: [
				draft(3, { id: id(43), createdAt: 103, state: "sent" }),
				draft(2),
				draft(1, { id: id(39), createdAt: 90 }),
			],
		});
		expect(h.calls.map(({ name, args }) => [name, ...args])).toEqual([
			["list", CONVERSATION],
			["outbox", ACCOUNT, null],
			["current", DRAFT],
		]);
		const shown = ready(h);
		expect(shown).toMatchObject({
			...current(2),
			history: [],
			locks: [],
			older: "available",
			refresh: "idle",
			save: "idle",
			changed: false,
			superseded: false,
			otherDraft: false,
			unsaved: false,
			asking: false,
		});
		expect(editorText(h)).toBe("Saved text 2");
		for (const value of [shown, shown.revision, shown.revision.content, shown.history, shown.locks])
			expect(Object.isFrozen(value)).toBe(true);
	});

	it.each([
		["no draft", []],
		["only ended drafts", [draft(2, { state: "sent" }), draft(1, { id: id(39), createdAt: 90 })]],
	] as const)("shows none for a conversation with %s", async (_name, rows) => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		const drafts = rows.map((row) => ({ ...row, state: "discarded" as const }));
		await answerReading(h, { current: null, drafts });
		expect(h.controller.getSnapshot().status).toBe("none");
		expect(h.names()).toEqual(["list"]);
		h.controller.open(null, null);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "none", conversationId: null });
		expect(h.names()).toEqual(["list"]);
	});

	it("offers a retry after a failure and says nothing about its reason", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").fail();
		expect(h.controller.getSnapshot().status).toBe("error");
		expect(JSON.stringify(h.controller.getSnapshot())).not.toContain("DYTEST");
		h.controller.retry();
		expect(h.controller.getSnapshot().status).toBe("loading");
		await answerReading(h, { current: current(2) });
		expect(ready(h).revision.rev).toBe(2);
	});

	it("keeps an empty conversation empty on screen while it looks again", async () => {
		const h = await opened({ current: null });
		const refreshed = refetch(h);
		expect(h.controller.getSnapshot().status).toBe("none");
		await answerReading(h, { current: current(1) });
		await refreshed;
		expect(ready(h).older).toBe("none");
	});

	it.each([
		["a list of another conversation", { conversationId: OTHER_CONVERSATION, drafts: [] }],
		[
			"a draft of another account",
			{ conversationId: CONVERSATION, drafts: [draft(2, { accountId: id(21) })] },
		],
		["a malformed list", { conversationId: CONVERSATION, drafts: [{ ...draft(2), rev: 0 }] }],
	])("refuses %s", async (_name, answer) => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").answer(answer);
		expect(h.controller.getSnapshot().status).toBe("error");
		expect(h.names()).toEqual(["list"]);
	});

	it.each([
		["another draft", current(2, undefined, undefined, { id: OTHER_DRAFT })],
		["another conversation", current(2, undefined, undefined, { conversationId: id(12) })],
		["another account", current(2, undefined, undefined, { accountId: id(21) })],
	])("refuses a current revision of %s", async (_name, answer) => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").answer({ conversationId: CONVERSATION, drafts: [draft(2)] });
		await h.waiting("outbox").answer({ accountId: ACCOUNT, items: [], nextBefore: null });
		await h.waiting("current").answer(answer);
		expect(h.controller.getSnapshot().status).toBe("error");
	});
});

describe("send proposals that lock the draft", () => {
	it.each(["APPROVED", "SCHEDULED", "SENDING", "RETRY_WAIT", "UNKNOWN"] as const)(
		"is locked by one that is %s",
		async (state) => {
			const h = await opened({ current: current(2), items: [proposal(60, state)] });
			expect(ready(h).locks).toEqual([proposal(60, state)]);
			ready(h).editor.type("Text while locked");
			expect(editorText(h)).toBe("Saved text 2");
			await h.controller.save({ draftId: DRAFT, expectedRev: 2, content: content("New text") });
			expect(h.names()).not.toContain("save");
		},
	);

	it.each([
		"PENDING_APPROVAL",
		"SENT",
		"FAILED",
		"NEEDS_REAPPROVAL",
		"CANCELLED",
		"REJECTED",
		"SUPERSEDED",
		"EXPIRED",
	] as const)("isn't locked by one that is %s", async (state) => {
		const h = await opened({ current: current(2), items: [proposal(60, state)] });
		expect(ready(h).locks).toEqual([]);
		ready(h).editor.type("New text");
		void press(h);
		expect(sent(h.waiting("save")).expectedRev).toBe(2);
	});

	it("looks through the account's pages up to the first one older than the draft", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").answer({ conversationId: CONVERSATION, drafts: [draft(2)] });
		await h.waiting("outbox").answer({
			accountId: ACCOUNT,
			items: [proposal(69, "APPROVED", { draftId: OTHER_DRAFT }), proposal(68, "SENT")],
			nextBefore: id(68),
		});
		expect(h.waiting("outbox").args).toEqual([ACCOUNT, id(68)]);
		await h.waiting("outbox").answer({
			accountId: ACCOUNT,
			items: [proposal(67, "SCHEDULED"), proposal(66, "SENT", { createdAt: 99 })],
			nextBefore: id(66),
		});
		await h.waiting("current").answer(current(2));
		expect(ready(h).locks.map((item) => item.id)).toEqual([id(67)]);
		expect(h.names()).toEqual(["list", "outbox", "outbox", "current"]);
	});

	it.each([
		["repeats itself", { accountId: ACCOUNT, items: [proposal(68, "SENT")], nextBefore: id(68) }],
		["is another account's", { accountId: id(21), items: [], nextBefore: null }],
	])("refuses a page that %s", async (_name, answer) => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").answer({ conversationId: CONVERSATION, drafts: [draft(2)] });
		await h
			.waiting("outbox")
			.answer({ accountId: ACCOUNT, items: [proposal(68, "SENT")], nextBefore: id(68) });
		await h.waiting("outbox").answer(answer);
		expect(h.controller.getSnapshot().status).toBe("error");
		expect(h.openCalls()).toEqual([]);
	});

	it.each(["APPROVED", "PENDING_APPROVAL"] as const)(
		"refuses a %s proposal of a revision that the draft doesn't have",
		async (state) => {
			const h = await opened({ current: current(2), items: [proposal(60, state, { rev: 3 })] });
			expect(h.controller.getSnapshot().status).toBe("error");
		},
	);

	it("lists all of the draft's proposals, also those that are over", async () => {
		const items = [
			proposal(62, "SCHEDULED"),
			proposal(61, "SENT", { draftId: OTHER_DRAFT }),
			proposal(60, "REJECTED"),
		];
		const h = await opened({ current: current(2), items });
		expect(ready(h).sends).toEqual([items[0], items[2]]);
	});
});

describe("saving", () => {
	it("sends one revision for one press and then shows it with its author", async () => {
		const h = await opened();
		ready(h).editor.type("New text");
		expect(ready(h)).toMatchObject({ changed: true, unsaved: true, save: "idle" });
		const pressed = press(h);
		void press(h);
		void press(h);
		expect(ready(h).save).toBe("saving");
		expect(ready(h).editor.getSnapshot()).toEqual({ body: "New text", baseRev: 2, saving: true });
		expect(h.names().filter((name) => name === "save")).toHaveLength(1);
		expect(h.waiting("save").args).toEqual([
			DRAFT,
			{ expectedRev: 2, content: content("New text") },
		]);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "New text") });
		await pressed;
		expect(ready(h)).toMatchObject({
			save: "saved",
			changed: false,
			unsaved: false,
			revision: { rev: 3, author: { kind: "owner" } },
		});
		expect(revs(ready(h).history)).toEqual([2]);
		expect(ready(h).editor.getSnapshot()).toEqual({ body: "New text", baseRev: 3, saving: false });
		expect(h.openCalls()).toEqual([]);
	});

	it("doesn't save the old text once more next to a changed one", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		await h.controller.saveAgain();
		expect(h.openCalls()).toEqual([]);
		expect(editorText(h)).toBe("My text");
	});

	it("never saves by itself, and not without a change", async () => {
		const h = await opened();
		await press(h);
		ready(h).editor.type("New text");
		ready(h).editor.type("Saved text 2");
		expect(ready(h).changed).toBe(false);
		await press(h);
		ready(h).editor.type("New text");
		void refetch(h).catch(() => {});
		await answerReading(h, { current: current(2) });
		expect(h.names()).not.toContain("save");
	});

	it.each([
		["another draft", { draftId: OTHER_DRAFT, expectedRev: 2, content: content("New text") }],
		["an older revision", { draftId: DRAFT, expectedRev: 1, content: content("New text") }],
		["text that isn't allowed", { draftId: DRAFT, expectedRev: 2, content: content("ok") }],
		[
			"text for another channel",
			{
				draftId: DRAFT,
				expectedRev: 2,
				content: { channel: "chat", threadTs: null, broadcast: false, body: "New text" },
			},
		],
	] as const)("doesn't send %s", async (name, intent) => {
		const h = await opened();
		const invalid = name === "text that isn't allowed";
		await h.controller.save(
			invalid
				? { ...intent, content: { ...intent.content, body: String.fromCodePoint(0x65, 0x301) } }
				: intent,
		);
		expect(h.names()).not.toContain("save");
	});

	it("keeps what is typed during a save, on top of the saved revision", async () => {
		const h = await opened();
		ready(h).editor.type("First");
		void press(h);
		ready(h).editor.type("First and more");
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "First") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: true, superseded: false });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "First and more",
			baseRev: 3,
			saving: false,
		});
		void press(h);
		expect(sent(h.waiting("save"))).toEqual({
			expectedRev: 3,
			content: content("First and more"),
		});
	});

	it("keeps a return to the old text during a save as a change of the saved revision", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		ready(h).editor.type("Saved text 2");
		void refetch(h);
		await answerReading(h, { current: current(2) });
		expect(ready(h)).toMatchObject({ save: "saving", changed: true, unsaved: true });
		const leaving = h.controller.confirmLeave();
		expect(ready(h).asking).toBe(true);
		h.controller.stay();
		await expect(leaving).resolves.toBe(false);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: true, superseded: false });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "Saved text 2",
			baseRev: 3,
			saving: false,
		});
		void press(h);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 3, content: content("Saved text 2") });
	});

	it.each([
		["is refused", "INVALID_REQUEST", { save: "idle", changed: false }],
		["gets no answer", "UNAVAILABLE", { save: "checking", changed: true }],
	] as const)(
		"has nothing left to save after a return to the old text when the save %s",
		async (_name, code, before) => {
			const h = await opened();
			ready(h).editor.type("My text");
			void press(h);
			ready(h).editor.type("Saved text 2");
			await h.waiting("save").fail(new ApiClientError(code));
			expect(ready(h)).toMatchObject(before);
			await answerReading(h, { current: current(2) });
			expect(ready(h)).toMatchObject({ save: "idle", changed: false, unsaved: false });
		},
	);

	async function conflict(): Promise<Harness> {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await h
			.waiting("save")
			.answer({ outcome: "conflict", current: current(3, "Their text", "agent") });
		expect(ready(h)).toMatchObject({
			save: "conflict",
			changed: true,
			superseded: true,
			revision: { rev: 3, author: { kind: "agent" } },
		});
		expect(editorText(h)).toBe("My text");
		expect(h.openCalls()).toEqual([]);
		return h;
	}

	it("keeps the typed text on a conflict and saves it on top when the owner wants that", async () => {
		const h = await conflict();
		await press(h);
		expect(h.openCalls()).toEqual([]);
		void h.controller.keepMine();
		void h.controller.keepMine();
		expect(h.names().filter((name) => name === "save")).toHaveLength(2);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 3, content: content("My text") });
		await h.waiting("save").answer({ outcome: "saved", current: current(4, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false, superseded: false });
		expect(revs(ready(h).history)).toEqual([3, 2]);
	});

	it("goes on from the revision that the owner chose when that save fails", async () => {
		const h = await conflict();
		void h.controller.keepMine();
		await h.waiting("save").fail();
		await answerReading(h, { current: current(3, "Their text", "agent") });
		expect(ready(h)).toMatchObject({ save: "failed", changed: true, superseded: false });
		void press(h);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 3, content: content("My text") });
	});

	it("has nothing left to choose when the newer revision has the very same text", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await h
			.waiting("save")
			.answer({ outcome: "conflict", current: current(3, "My text", "agent") });
		expect(ready(h)).toMatchObject({ changed: false, superseded: false, unsaved: false });
		expect(editorText(h)).toBe("My text");
	});

	it("shows the newer revision when the owner prefers it", async () => {
		const h = await conflict();
		h.controller.takeNewer();
		expect(ready(h)).toMatchObject({ save: "idle", changed: false, superseded: false });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "Their text",
			baseRev: 3,
			saving: false,
		});
		expect(h.names().filter((name) => name === "save")).toHaveLength(1);
	});

	it("doesn't drop the text for a newer revision while a save is under way", async () => {
		const h = await conflict();
		void h.controller.keepMine();
		h.controller.takeNewer();
		expect(editorText(h)).toBe("My text");
		await h.waiting("save").answer({ outcome: "conflict", current: current(4, "Again", "ai") });
		expect(ready(h)).toMatchObject({ save: "conflict", superseded: true });
		expect(editorText(h)).toBe("My text");
	});

	it("keeps the typed text when an approved send holds the draft, until that send ends", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await h.waiting("save").answer({ outcome: "locked", current: current(2) });
		expect(ready(h).save).toBe("locked");
		await answerReading(h, { current: current(2), items: [proposal(60, "SENDING")] });
		expect(ready(h)).toMatchObject({ save: "locked", changed: true });
		expect(ready(h).locks).toHaveLength(1);
		await press(h);
		expect(h.names().filter((name) => name === "save")).toHaveLength(1);
		void refetch(h);
		await answerReading(h, { current: current(2), items: [proposal(60, "CANCELLED")] });
		expect(ready(h)).toMatchObject({ save: "failed", changed: true, locks: [] });
		expect(editorText(h)).toBe("My text");
		void press(h);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 2, content: content("My text") });
	});

	it.each(["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND", "CLIENT_INVALID_REQUEST"] as const)(
		"keeps the text after the refusal %s and reads the draft again",
		async (code) => {
			const h = await opened();
			ready(h).editor.type("My text");
			void press(h);
			await h.waiting("save").fail(new ApiClientError(code));
			expect(ready(h)).toMatchObject({ save: "refused", changed: true });
			await answerReading(h, { current: current(2, undefined, undefined, { state: "sent" }) });
			expect(ready(h)).toMatchObject({ save: "refused", changed: true, draft: { state: "sent" } });
			expect(editorText(h)).toBe("My text");
			await press(h);
			expect(h.names().filter((name) => name === "save")).toHaveLength(1);
		},
	);
});

describe("a save without an answer", () => {
	const lost: readonly (readonly [string, (h: Harness) => Promise<void>])[] = [
		...(
			[
				"UNAVAILABLE",
				"CLIENT_UNAVAILABLE",
				"CLIENT_INVALID_RESPONSE",
				"CLIENT_ABORTED",
			] as const satisfies readonly ApiClientErrorCode[]
		).map(
			(code) => [code, (h: Harness) => h.waiting("save").fail(new ApiClientError(code))] as const,
		),
		["an unknown error", (h) => h.waiting("save").fail()],
		["a malformed answer", (h) => h.waiting("save").answer({ outcome: "saved" })],
		[
			"an answer about another draft",
			(h) =>
				h.waiting("save").answer({
					outcome: "saved",
					current: current(3, "My text", "owner", { id: OTHER_DRAFT }),
				}),
		],
	];

	async function losing(lose: (h: Harness) => Promise<void> = (h) => h.waiting("save").fail()) {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await lose(h);
		expect(ready(h)).toMatchObject({ save: "checking", changed: true });
		return h;
	}
	const saves = (h: Harness): number => h.names().filter((name) => name === "save").length;

	it.each(lost)("isn't repeated after %s when the hub has the text", async (_name, lose) => {
		const h = await losing(lose);
		await press(h);
		await h.controller.keepMine();
		expect(saves(h)).toBe(1);
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false, revision: { rev: 3 } });
		expect(ready(h).editor.getSnapshot()).toEqual({ body: "My text", baseRev: 3, saving: false });
		await press(h);
		expect(saves(h)).toBe(1);
	});

	it("can be repeated once the hub is known not to have the text", async () => {
		const h = await losing();
		await answerReading(h, { current: current(2) });
		expect(ready(h)).toMatchObject({ save: "failed", changed: true, superseded: false });
		expect(saves(h)).toBe(1);
		void press(h);
		expect(saves(h)).toBe(2);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 2, content: content("My text") });
	});

	const elsewhere = { ...content("My text"), to: ["other@example.invalid"] } as DraftContent;
	it.each([
		["the same text by someone else", current(3, "My text", "agent")],
		["another text by the owner", current(3, "Another text")],
		[
			"the same text for someone else",
			{ draft: draft(3), revision: { ...revision(3), content: elsewhere } },
		],
	])("doesn't take %s for the saved one", async (_name, answer) => {
		const h = await losing();
		ready(h).editor.type("My text and more");
		await answerReading(h, { current: answer });
		expect(ready(h)).toMatchObject({ save: "failed", changed: true, superseded: true });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "My text and more",
			baseRev: 2,
			saving: false,
		});
		expect(saves(h)).toBe(1);
	});

	it("keeps what was typed since, on top of the saved revision", async () => {
		const h = await losing();
		ready(h).editor.type("My text and more");
		expect(ready(h).save).toBe("checking");
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: true, superseded: false });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "My text and more",
			baseRev: 3,
			saving: false,
		});
	});

	it("keeps a return to the old text while nobody knows whether the save worked", async () => {
		const h = await losing();
		await h.waiting("list").fail();
		ready(h).editor.type("Saved text 2");
		expect(ready(h)).toMatchObject({ save: "unknown", changed: true, unsaved: true });
		h.controller.retry();
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: true, superseded: false });
		expect(ready(h).editor.getSnapshot()).toEqual({
			body: "Saved text 2",
			baseRev: 3,
			saving: false,
		});
	});

	it("has nothing left to save when someone else wrote the very same text", async () => {
		const h = await losing();
		await answerReading(h, { current: current(3, "My text", "agent") });
		expect(ready(h)).toMatchObject({ save: "idle", changed: false, superseded: false });
	});

	it("allows no other save while nobody knows, and asks again on request", async () => {
		const h = await losing();
		await h.waiting("list").fail();
		expect(ready(h)).toMatchObject({ save: "unknown", changed: true, refresh: "failed" });
		await press(h);
		h.controller.takeNewer();
		expect(saves(h)).toBe(1);
		expect(editorText(h)).toBe("My text");
		h.controller.retry();
		expect(ready(h).save).toBe("checking");
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false });
		expect(saves(h)).toBe(1);
	});

	it("isn't judged by a reading that began before it ended", async () => {
		const h = await opened();
		void refetch(h);
		ready(h).editor.type("My text");
		void press(h);
		await h.waiting("save").fail();
		await answerReading(h, { current: current(2) });
		expect(ready(h).save).toBe("checking");
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false });
	});

	it("is settled by an event when the request itself never ends", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		const request = h.waiting("save");
		void refetch(h);
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false });
		ready(h).editor.type("Next text");
		void press(h);
		expect(saves(h)).toBe(2);
		await request.answer({ outcome: "saved", current: current(3, "My text") });
		expect(ready(h).save).toBe("saving");
		expect(editorText(h)).toBe("Next text");
	});

	it("is settled when the owner comes back to the conversation", async () => {
		const h = await losing();
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		h.controller.open(ACCOUNT, CONVERSATION);
		for (const call of h.openCalls().slice(0, -1)) await call.fail();
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", changed: false, unsaved: false });
	});
});

describe("refreshing", () => {
	it("keeps the unsaved text and says that a newer revision came", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		const refreshed = refetch(h);
		expect(ready(h)).toMatchObject({ refresh: "pending", revision: { rev: 2 } });
		await answerReading(h, { current: current(3, "Their text", "ai") });
		await refreshed;
		expect(ready(h)).toMatchObject({
			refresh: "idle",
			save: "idle",
			changed: true,
			superseded: true,
			revision: { rev: 3, content: { body: "Their text" } },
		});
		expect(ready(h).editor.getSnapshot()).toEqual({ body: "My text", baseRev: 2, saving: false });
		ready(h).editor.type("My longer text");
		expect(ready(h).superseded).toBe(true);
		ready(h).editor.type("Their text");
		expect(ready(h)).toMatchObject({ changed: false, superseded: false });
	});

	it("shows a newer revision at once when nothing is unsaved", async () => {
		const h = await opened();
		void refetch(h);
		await answerReading(h, { current: current(3, "Their text", "ai") });
		expect(ready(h)).toMatchObject({ changed: false, superseded: false });
		expect(editorText(h)).toBe("Their text");
	});

	it("doesn't bring back an older revision after a save", async () => {
		const h = await opened();
		void refetch(h);
		ready(h).editor.type("My text");
		void press(h);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") });
		await answerReading(h, { current: current(2) });
		expect(ready(h).revision.rev).toBe(3);
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h)).toMatchObject({ save: "saved", refresh: "idle", revision: { rev: 3 } });
	});

	it("doesn't call somebody else's newer revision the saved one", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") });
		void refetch(h);
		await answerReading(h, { current: current(3, "My text") });
		expect(ready(h).save).toBe("saved");
		void refetch(h);
		await answerReading(h, { current: current(4, "Their text", "agent") });
		expect(ready(h)).toMatchObject({ save: "idle", revision: { rev: 4 } });
	});

	it.each([
		["saved", current(3, "My text"), false],
		["conflict", current(3, "Third text", "ai"), true],
	] as const)(
		"doesn't go back to an older revision for a late %s",
		async (outcome, late, changed) => {
			const h = await opened();
			ready(h).editor.type("My text");
			void press(h);
			void refetch(h);
			await answerReading(h, { current: current(4, "Their text", "agent") });
			await h.waiting("save").answer({ outcome, current: late });
			expect(ready(h)).toMatchObject({ save: "idle", changed, revision: { rev: 4 } });
			expect(editorText(h)).toBe(changed ? "My text" : "Their text");
		},
	);

	const unsaved = [
		["failed", (h: Harness) => h.waiting("save").fail()],
		["refused", (h: Harness) => h.waiting("save").fail(new ApiClientError("INVALID_REQUEST"))],
	] as const;

	it.each(unsaved)(
		"reports the text of a %s save as saved when it arrives after all",
		async (save, end) => {
			const h = await opened();
			ready(h).editor.type("My text");
			void press(h);
			await end(h);
			await answerReading(h, { current: current(2) });
			expect(ready(h)).toMatchObject({ save, changed: true });
			void refetch(h);
			await answerReading(h, { current: current(3, "My text") });
			expect(ready(h)).toMatchObject({ save: "saved", changed: false, unsaved: false });
		},
	);

	it.each([
		...unsaved,
		[
			"conflict",
			(h: Harness) =>
				h.waiting("save").answer({ outcome: "conflict", current: current(3, "Their text", "ai") }),
		],
	] as const)("forgets the outcome %s when another revision arrives", async (save, end) => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await end(h);
		if (save !== "conflict") await answerReading(h, { current: current(2) });
		expect(ready(h).save).toBe(save);
		void refetch(h);
		await answerReading(h, { current: current(4, "Newest text", "agent") });
		expect(ready(h)).toMatchObject({ save: "idle", changed: true, superseded: true });
		expect(editorText(h)).toBe("My text");
	});

	it("keeps the last state after a failure, with a retry", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		const refreshed = refetch(h);
		void refreshed.catch(() => {});
		await h.waiting("list").fail();
		await expect(refreshed).rejects.toThrow("Draft refresh failed");
		expect(ready(h)).toMatchObject({ refresh: "failed", save: "idle", revision: { rev: 2 } });
		expect(editorText(h)).toBe("My text");
		h.controller.retry();
		await answerReading(h, { current: current(2) });
		expect(ready(h).refresh).toBe("idle");
	});

	it("reads once more when an event comes during a reading, with one request at a time", async () => {
		const h = await opened();
		const first = refetch(h);
		const second = refetch(h);
		expect(h.names().filter((name) => name === "list")).toHaveLength(2);
		await answerReading(h, { current: current(3) });
		expect(ready(h).revision.rev).toBe(2);
		await answerReading(h, { current: current(4) });
		await Promise.all([first, second]);
		expect(ready(h).revision.rev).toBe(4);
		expect(h.names().filter((name) => name === "list")).toHaveLength(3);
	});

	it("ends its own reading with the signal, but not one that the owner began", async () => {
		const h = await opened();
		const event = new AbortController();
		const refreshed = refetch(h, event.signal);
		void refreshed.catch(() => {});
		const list = h.waiting("list");
		event.abort();
		expect(list.signal.aborted).toBe(true);
		await list.fail();
		await expect(refreshed).rejects.toThrow("Draft refresh failed");
		await expect(refetch(h, event.signal)).rejects.toThrow("Draft refresh failed");

		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		const later = new AbortController();
		const joined = refetch(h, later.signal);
		void joined.catch(() => {});
		later.abort();
		expect(h.waiting("list").signal.aborted).toBe(false);
		await answerReading(h, { current: null });
		await answerReading(h, { current: null });
		await expect(joined).rejects.toThrow("Draft refresh failed");
		expect(h.controller.getSnapshot().status).toBe("none");
	});

	it("follows the owner to another conversation instead of failing", async () => {
		const h = await opened();
		const refreshed = refetch(h);
		const old = h.waiting("list");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		await old.fail();
		await answerReading(h, { current: null });
		await expect(refreshed).resolves.toBeUndefined();
		await expect(harness().controller.refetch(new AbortController().signal)).resolves.toBe(
			undefined,
		);
	});

	it("doesn't swap an open draft for a newer one, but offers it", async () => {
		const h = await opened();
		const newer = draft(1, { id: OTHER_DRAFT, createdAt: 300 });
		void refetch(h);
		await answerReading(h, { current: current(2), drafts: [newer, draft(2)] });
		expect(ready(h)).toMatchObject({ otherDraft: true, draft: { id: DRAFT } });
		ready(h).editor.type("My text");
		void h.controller.openOtherDraft();
		expect(h.controller.getSnapshot().asking).toBe(true);
		h.controller.stay();
		await settled();
		expect(h.openCalls()).toEqual([]);
		void h.controller.openOtherDraft();
		h.controller.leave();
		await settled();
		expect(h.controller.getSnapshot().status).toBe("loading");
		await answerReading(h, {
			current: current(1, "Newer draft", "agent", { id: OTHER_DRAFT, createdAt: 300 }),
			drafts: [newer, draft(2)],
		});
		expect(ready(h)).toMatchObject({ otherDraft: false, draft: { id: OTHER_DRAFT } });
		expect(editorText(h)).toBe("Newer draft");
	});

	it("keeps a draft with unsaved text that the list doesn't name any more", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void refetch(h);
		await answerReading(h, { current: current(2), drafts: [] });
		expect(ready(h)).toMatchObject({ draft: { id: DRAFT }, changed: true });
		expect(editorText(h)).toBe("My text");
	});

	it.each([
		["sent", "My text"],
		["sent", "Saved text 2"],
		["discarded", "My text"],
		["discarded", "Saved text 2"],
	] as const)("keeps a draft that was %s, with %s, until it is left", async (state, text) => {
		const h = await opened();
		ready(h).editor.type(text);
		const ended = current(2, undefined, undefined, { state });
		const newer = draft(1, { id: OTHER_DRAFT, createdAt: 300 });
		void refetch(h);
		await answerReading(h, { current: ended });
		const changed = text === "My text";
		expect(ready(h)).toMatchObject({ draft: { state }, changed, otherDraft: false });
		void refetch(h);
		await answerReading(h, { current: ended, drafts: [newer, ended.draft] });
		expect(ready(h)).toMatchObject({ draft: { state }, changed, otherDraft: true });
		expect(editorText(h)).toBe(text);
		void h.controller.confirmLeave();
		h.controller.leave();
		h.controller.open(null, null);
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: null, drafts: [ended.draft] });
		expect(h.controller.getSnapshot()).toMatchObject({ status: "none", unsaved: false });
	});

	it("hides a draft that the hub doesn't name any more", async () => {
		const h = await opened();
		void refetch(h);
		await answerReading(h, { current: null });
		expect(h.controller.getSnapshot().status).toBe("none");
	});
});

describe("older revisions", () => {
	it("loads 32 at a time, the ones before the oldest shown", async () => {
		const h = await opened({ current: current(40) });
		expect(h.names()).not.toContain("history");
		h.controller.loadOlder();
		h.controller.loadOlder();
		expect(ready(h).older).toBe("loading");
		expect(h.names().filter((name) => name === "history")).toHaveLength(1);
		expect(h.waiting("history").args).toEqual([DRAFT, 7]);
		await h.waiting("history").answer(page(range(8, 39), 39));
		expect(revs(ready(h).history)).toEqual(revs(range(8, 39)).reverse());
		expect(ready(h).older).toBe("available");
		h.controller.loadOlder();
		expect(h.waiting("history").args).toEqual([DRAFT, null]);
		await h.waiting("history").answer(page(range(1, 32), 32));
		expect(revs(ready(h).history)).toEqual(revs(range(1, 39)).reverse());
		expect(ready(h).older).toBe("none");
		expect(Object.isFrozen(ready(h).history)).toBe(true);
		h.controller.loadOlder();
		expect(h.openCalls()).toEqual([]);
	});

	it("loads only as many as it's asked for", async () => {
		const h = await opened({ current: current(6) });
		h.controller.loadOlder(1);
		expect(h.waiting("history").args).toEqual([DRAFT, 4]);
		await h.waiting("history").answer(page(range(5, 6)));
		expect(revs(ready(h).history)).toEqual([5]);
		expect(ready(h).older).toBe("available");
		h.controller.loadOlder(9);
		expect(h.waiting("history").args).toEqual([DRAFT, null]);
		await h.waiting("history").answer(page(range(1, 6)));
		expect(revs(ready(h).history)).toEqual([5, 4, 3, 2, 1]);
	});

	it("goes on when the hub sends fewer revisions than asked", async () => {
		const h = await opened({ current: current(6) });
		h.controller.loadOlder();
		await h.waiting("history").answer(page(range(1, 2), 2));
		expect(h.waiting("history").args).toEqual([DRAFT, 2]);
		expect(ready(h).history).toEqual([]);
		await h.waiting("history").answer(page(range(3, 6)));
		expect(revs(ready(h).history)).toEqual([5, 4, 3, 2, 1]);
	});

	it.each([
		["another draft's", { ...page([]), draftId: OTHER_DRAFT }],
		["an empty", page([])],
		["a misplaced", page(range(2, 3))],
	])("refuses %s page and tries again on request", async (_name, answer) => {
		const h = await opened({ current: current(4) });
		h.controller.loadOlder();
		await h.waiting("history").answer(answer);
		expect(ready(h)).toMatchObject({ older: "failed", history: [] });
		h.controller.loadOlder();
		await h.waiting("history").answer(page(range(1, 4)));
		expect(revs(ready(h).history)).toEqual([3, 2, 1]);
	});

	it("ignores a late page of another draft", async () => {
		const h = await opened({ current: current(4) });
		h.controller.loadOlder();
		const late = h.waiting("history");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		expect(late.signal.aborted).toBe(true);
		await answerReading(h, {
			current: current(4, "Other draft", "owner", {
				id: OTHER_DRAFT,
				conversationId: OTHER_CONVERSATION,
			}),
		});
		await late.answer(page(range(1, 4)));
		expect(ready(h)).toMatchObject({ draft: { id: OTHER_DRAFT }, history: [], older: "available" });
	});

	it("keeps the list without a gap when revisions arrive", async () => {
		const h = await opened({ current: current(3) });
		h.controller.loadOlder();
		ready(h).editor.type("Four");
		void press(h);
		await h.waiting("save").answer({ outcome: "saved", current: current(4, "Four") });
		await h.waiting("history").answer(page(range(1, 3)));
		expect(revs(ready(h).history)).toEqual([3, 2, 1]);
		h.controller.loadOlder();
		void refetch(h);
		await answerReading(h, { current: current(6) });
		expect(ready(h)).toMatchObject({ history: [], older: "available" });
		h.controller.loadOlder();
		const page6 = h.waiting("history");
		void refetch(h);
		await answerReading(h, { current: current(8) });
		await page6.answer(page(range(1, 6)));
		expect(ready(h)).toMatchObject({ history: [], older: "available" });
	});
});

describe("unsaved text and leaving", () => {
	it("stays with its own draft when the conversation changes without asking", async () => {
		const h = await opened();
		const { editor } = ready(h);
		editor.type("My text");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "loading", unsaved: true });
		await answerReading(h, {
			current: current(1, "Other draft", "ai", {
				id: OTHER_DRAFT,
				conversationId: OTHER_CONVERSATION,
			}),
		});
		editor.type("Typed into a view that is gone");
		expect(editorText(h)).toBe("Other draft");
		expect(editor.getSnapshot().body).toBe("My text");
		expect(ready(h)).toMatchObject({ changed: false, unsaved: true });
		await expect(h.controller.confirmLeave()).resolves.toBe(true);
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, {
			current: current(2),
			drafts: [draft(1, { id: id(42), createdAt: 300 }), draft(2)],
		});
		expect(ready(h)).toMatchObject({ changed: true, draft: { id: DRAFT }, otherDraft: true });
		expect(editorText(h)).toBe("My text");
	});

	it("drops late answers of a conversation that was left", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		const list = h.waiting("list");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		expect(list.signal.aborted).toBe(true);
		await list.answer({ conversationId: CONVERSATION, drafts: [draft(2)] });
		expect(h.names()).toEqual(["list", "list"]);
		expect(h.controller.getSnapshot()).toMatchObject({
			status: "loading",
			conversationId: OTHER_CONVERSATION,
		});
	});

	it("lets the owner go when nothing is unsaved", async () => {
		const h = await opened();
		await expect(h.controller.confirmLeave()).resolves.toBe(true);
		expect(h.controller.getSnapshot().asking).toBe(false);
	});

	it("asks before unsaved text is left, and keeps or drops it as told", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		const first = h.controller.confirmLeave();
		expect(ready(h).asking).toBe(true);
		h.controller.stay();
		await expect(first).resolves.toBe(false);
		expect(ready(h)).toMatchObject({ asking: false, changed: true });
		const second = h.controller.confirmLeave();
		const third = h.controller.confirmLeave();
		await expect(second).resolves.toBe(false);
		h.controller.leave();
		await expect(third).resolves.toBe(true);
		expect(ready(h)).toMatchObject({ asking: false, changed: false, unsaved: false });
		expect(editorText(h)).toBe("Saved text 2");
	});

	it("drops only the text of the draft that is left", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		const other = { id: OTHER_DRAFT, conversationId: OTHER_CONVERSATION };
		await answerReading(h, { current: current(1, "Other draft", "ai", other) });
		putOnScreen(h);
		ready(h).editor.type("Other text");
		const leaving = h.controller.confirmLeave();
		h.controller.leave();
		await expect(leaving).resolves.toBe(true);
		expect(editorText(h)).toBe("Other draft");
		expect(ready(h)).toMatchObject({ changed: false, unsaved: true });
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: current(2) });
		expect(editorText(h)).toBe("My text");
	});

	it("lists the text of a draft that isn't shown, until it is dropped", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		expect(h.controller.getSnapshot().left).toEqual([]);
		h.controller.dropLeft(DRAFT);
		expect(ready(h).changed).toBe(true);
		h.controller.open(null, null);
		const { left } = h.controller.getSnapshot();
		expect(left).toEqual([
			{ draftId: DRAFT, accountId: ACCOUNT, subject: "Subject", body: "My text", baseRev: 2 },
		]);
		expect(Object.isFrozen(left) && left.every(Object.isFrozen)).toBe(true);
		h.controller.dropLeft(OTHER_DRAFT);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		expect(h.controller.getSnapshot().left).toBe(left);
		expect(h.controller.getSnapshot().unsaved).toBe(true);
		h.controller.dropLeft(DRAFT);
		expect(h.controller.getSnapshot()).toMatchObject({ left: [], unsaved: false });
	});

	it("lists the text of a known draft too while no field shows it", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: current(2) });
		const takeAway = [putOnScreen(h), putOnScreen(h)];
		ready(h).editor.type("My text");
		expect(ready(h)).toMatchObject({ left: [], mustAsk: true });
		takeAway[0]?.();
		expect(ready(h)).toMatchObject({ left: [], mustAsk: true });
		const leaving = h.controller.confirmLeave();
		takeAway[1]?.();
		await expect(leaving).resolves.toBe(false);
		expect(ready(h)).toMatchObject({ left: [{ body: "My text" }], mustAsk: false, asking: false });
		await expect(h.controller.confirmLeave()).resolves.toBe(true);
		putOnScreen(h);
		expect(ready(h)).toMatchObject({ left: [], mustAsk: true, changed: true });
	});

	it("drops a listed text together with the outcome of its save", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: current(2) });
		ready(h).editor.type("My text");
		void press(h);
		await h.waiting("save").fail(new ApiClientError("FORBIDDEN"));
		await answerReading(h, { current: current(2) });
		expect(ready(h)).toMatchObject({ save: "refused", left: [{ body: "My text" }] });
		h.controller.dropLeft(DRAFT);
		expect(ready(h)).toMatchObject({ save: "idle", changed: false, left: [], unsaved: false });
		expect(editorText(h)).toBe("Saved text 2");
	});

	it("doesn't end a question when the field of an earlier draft goes", async () => {
		const h = harness();
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: current(2) });
		const takeAway = putOnScreen(h);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		const other = { id: OTHER_DRAFT, conversationId: OTHER_CONVERSATION };
		await answerReading(h, { current: current(1, "Other draft", "ai", other) });
		putOnScreen(h);
		ready(h).editor.type("Other text");
		void h.controller.confirmLeave();
		takeAway();
		expect(ready(h)).toMatchObject({ asking: true, mustAsk: true, left: [] });
	});

	it("doesn't list a text any more once its late save is through", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		h.controller.open(null, null);
		expect(h.controller.getSnapshot().left).toMatchObject([{ body: "My text" }]);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") });
		expect(h.controller.getSnapshot()).toMatchObject({ left: [], unsaved: false });
	});

	it("drops nothing without a question", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		h.controller.leave();
		expect(editorText(h)).toBe("My text");
	});

	it("opens the way by itself once a running save is through", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		const leaving = h.controller.confirmLeave();
		expect(ready(h).asking).toBe(true);
		await h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") });
		await expect(leaving).resolves.toBe(true);
		expect(ready(h).asking).toBe(false);
	});

	it("goes on asking when that save fails, and when the owner goes elsewhere says no", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		const leaving = h.controller.confirmLeave();
		await h.waiting("save").answer({ outcome: "conflict", current: current(3, "Theirs", "ai") });
		expect(ready(h).asking).toBe(true);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		await expect(leaving).resolves.toBe(false);
		expect(h.controller.getSnapshot()).toMatchObject({ asking: false, unsaved: true });
	});

	it("doesn't report a save whose text was dropped", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		void h.controller.confirmLeave();
		h.controller.leave();
		expect(ready(h)).toMatchObject({ save: "saving", changed: false });
		await h.waiting("save").fail();
		await answerReading(h, { current: current(2) });
		expect(ready(h)).toMatchObject({ save: "idle", changed: false });
	});

	it("changes the snapshot with the first key only", async () => {
		const h = await opened();
		const notify = vi.fn();
		h.controller.subscribe(notify);
		ready(h).editor.type("M");
		const typed = h.controller.getSnapshot();
		ready(h).editor.type("My");
		expect(h.controller.getSnapshot()).toBe(typed);
		expect(notify).toHaveBeenCalledTimes(2);
		expect(editorText(h)).toBe("My");
	});
});

describe("subscribers and closing", () => {
	it("goes on when a subscriber throws, rejects or leaves", async () => {
		const h = harness();
		const seen = vi.fn();
		const leave = h.controller.subscribe(() => {
			throw new Error("DYTEST subscriber");
		});
		h.controller.subscribe(() => Promise.reject(new Error("DYTEST subscriber")) as never);
		h.controller.subscribe(seen);
		h.controller.open(ACCOUNT, CONVERSATION);
		await answerReading(h, { current: current(2) });
		expect(ready(h).revision.rev).toBe(2);
		const before = seen.mock.calls.length;
		leave();
		void refetch(h).catch(() => {});
		expect(seen.mock.calls.length).toBeGreaterThan(before);
	});

	it("aborts what is open, waits for it and starts nothing afterwards", async () => {
		const h = await opened({ current: current(4) });
		h.controller.loadOlder();
		ready(h).editor.type("My text");
		const pressed = press(h);
		const refreshed = refetch(h);
		void refreshed.catch(() => {});
		const leaving = h.controller.confirmLeave();
		const waiting = h.openCalls();
		expect(waiting.map(({ name }) => name).sort()).toEqual(["history", "list", "save"]);
		const closed = vi.fn();
		const closing = h.controller.close();
		void closing.then(closed);
		expect(h.controller.close()).toBe(closing);
		expect(waiting.every(({ signal }) => signal.aborted)).toBe(true);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "closed", unsaved: false });
		await expect(leaving).resolves.toBe(false);
		const total = h.calls.length;
		for (const call of waiting) {
			await settled();
			expect(closed).not.toHaveBeenCalled();
			if (call.name === "save") await call.answer({ outcome: "locked", current: current(4) });
			else if (call.name === "list")
				await call.answer({ conversationId: CONVERSATION, drafts: [draft(4)] });
			else await call.answer(page(range(1, 2), 2));
		}
		await closing;
		await pressed;
		await expect(refreshed).rejects.toThrow("Draft refresh failed");
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		h.controller.retry();
		h.controller.loadOlder();
		await h.controller.keepMine();
		await h.controller.openOtherDraft();
		await h.controller.save({ draftId: DRAFT, expectedRev: 4, content: content("Late") });
		await expect(refetch(h)).rejects.toThrow("Draft refresh failed");
		await expect(h.controller.confirmLeave()).resolves.toBe(true);
		expect(h.calls).toHaveLength(total);
		expect(h.controller.getSnapshot().status).toBe("closed");
	});

	it("doesn't read a lost save back after closing", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		const closing = h.controller.close();
		await h.waiting("save").fail();
		await closing;
		expect(h.openCalls()).toEqual([]);
	});

	it("closes while telling its subscribers", async () => {
		const h = harness();
		h.controller.subscribe(() => void h.controller.close());
		h.controller.open(ACCOUNT, CONVERSATION);
		await h.waiting("list").fail();
		await h.controller.close();
		expect(h.controller.getSnapshot().status).toBe("closed");
		expect(h.names()).toEqual(["list"]);
	});
});
