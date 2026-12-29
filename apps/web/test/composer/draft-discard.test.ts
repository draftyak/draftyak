import { ApiClientError, type ApiClientErrorCode } from "@draftyak/client";
import type { CurrentDraft } from "@draftyak/protocol/draft-read";
import type { DraftLock } from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it } from "vitest";
import {
	ACCOUNT,
	answerReading,
	CONVERSATION,
	closeHarnesses,
	content,
	current,
	DRAFT,
	editorText,
	type Harness,
	OTHER_CONVERSATION,
	OTHER_DRAFT,
	opened,
	press,
	proposal,
	ready,
	settled,
} from "./draft-fixtures.ts";

const ended = (state: "sent" | "discarded", rev = 2): CurrentDraft =>
	current(rev, undefined, undefined, { state });
const DISCARDED = { outcome: "discarded", current: ended("discarded") };
const locked = (reason: DraftLock) => ({ outcome: "locked", reason, current: current(2) });
const waits = () => proposal(70, "PENDING_APPROVAL", { rev: 2 });

const discard = (h: Harness, rev = 2): Promise<void> => h.controller.discard(DRAFT, rev);
const count = (h: Harness, name: "discard" | "save"): number =>
	h.names().filter((called) => called === name).length;
const event = (h: Harness): void =>
	void h.controller.refetch(new AbortController().signal).catch(() => {});

afterEach(closeHarnesses);

describe("discarding a draft", () => {
	it("asks once for one press and keeps the discarded draft on the screen", async () => {
		const h = await opened();
		const pressed = discard(h);
		void discard(h);
		expect(ready(h)).toMatchObject({ discard: "discarding", draft: { state: "open" } });
		expect(h.waiting("discard").args).toEqual([DRAFT, { expectedRev: 2 }]);
		await h.waiting("discard").answer(DISCARDED);
		await pressed;
		expect(ready(h)).toMatchObject({ discard: "discarded", draft: { state: "discarded" } });
		expect(editorText(h)).toBe("Saved text 2");
		await discard(h);
		expect(count(h, "discard")).toBe(1);
		expect(h.openCalls()).toEqual([]);
	});

	it("drops the unsaved text with the draft", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		expect(editorText(h)).toBe("My text");
		await h.waiting("discard").answer(DISCARDED);
		expect(ready(h)).toMatchObject({ discard: "discarded", changed: false, unsaved: false });
		expect(editorText(h)).toBe("Saved text 2");
	});

	it.each([
		["more", "My text", "My text and more"],
		["the first text", "Saved text 2", "My text"],
	])("keeps %s that is typed during the request", async (_name, before, after) => {
		const h = await opened();
		ready(h).editor.type(before);
		void discard(h);
		ready(h).editor.type(after);
		await h.waiting("discard").answer(DISCARDED);
		expect(ready(h)).toMatchObject({ discard: "discarded", changed: true, unsaved: true });
		expect(editorText(h)).toBe(after);
	});

	it("asks for nothing when another revision or another draft is on the screen", async () => {
		const h = await opened();
		await h.controller.discard(OTHER_DRAFT, 2);
		expect(ready(h).discard).toBe("idle");
		await discard(h, 1);
		expect(ready(h).discard).toBe("conflict");
		expect(count(h, "discard")).toBe(0);
	});

	it("shows a newer revision instead, and says so until the next one comes", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		await h
			.waiting("discard")
			.answer({ outcome: "conflict", current: current(3, "Their text", "agent") });
		expect(ready(h)).toMatchObject({ discard: "conflict", superseded: true, revision: { rev: 3 } });
		expect(editorText(h)).toBe("My text");
		expect(h.openCalls()).toEqual([]);
		event(h);
		await answerReading(h, { current: current(4, "Their next text", "agent") });
		expect(ready(h)).toMatchObject({ discard: "idle", revision: { rev: 4 } });
		void discard(h, 4);
		expect(h.waiting("discard").args).toEqual([DRAFT, { expectedRev: 4 }]);
	});

	it("says that the draft was sent first, and keeps the text", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		await h.waiting("discard").answer({ outcome: "conflict", current: ended("sent") });
		expect(ready(h)).toMatchObject({ discard: "conflict", draft: { state: "sent" } });
		expect(editorText(h)).toBe("My text");
	});

	it("is done when somebody else discarded a newer revision first", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		await h.waiting("discard").answer({ outcome: "conflict", current: ended("discarded", 3) });
		expect(ready(h)).toMatchObject({ discard: "discarded", unsaved: false, revision: { rev: 3 } });
	});

	it("names the request for a send that holds the draft, until that is over", async () => {
		const h = await opened();
		void discard(h);
		await h.waiting("discard").answer(locked("PENDING_APPROVAL"));
		expect(ready(h).discard).toBe("waiting");
		await answerReading(h, { current: current(2), items: [waits()] });
		expect(ready(h)).toMatchObject({ discard: "waiting", waiting: { rev: 2 } });
		event(h);
		await answerReading(h, {
			current: current(2),
			items: [proposal(70, "APPROVED", { rev: 2 })],
		});
		expect(ready(h).discard).toBe("locked");
		await discard(h);
		expect(count(h, "discard")).toBe(1);
		event(h);
		await answerReading(h, {
			current: current(2),
			items: [proposal(70, "CANCELLED", { rev: 2 })],
		});
		expect(ready(h).discard).toBe("failed");
		void discard(h);
		expect(count(h, "discard")).toBe(2);
	});

	it.each([
		["sent", "conflict"],
		["discarded", "discarded"],
	] as const)("follows an approved send until the draft is %s", async (state, outcome) => {
		const h = await opened();
		void discard(h);
		await h.waiting("discard").answer(locked("APPROVED"));
		expect(ready(h).discard).toBe("locked");
		await answerReading(h, { current: ended(state) });
		expect(ready(h).discard).toBe(outcome);
	});

	it.each(["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND", "CLIENT_INVALID_REQUEST"] as const)(
		"changes nothing after the refusal %s and reads the draft again",
		async (code) => {
			const h = await opened();
			ready(h).editor.type("My text");
			void discard(h);
			await h.waiting("discard").fail(new ApiClientError(code));
			expect(ready(h)).toMatchObject({ discard: "refused", changed: true });
			await answerReading(h, { current: current(2) });
			expect(ready(h).discard).toBe("refused");
			expect(editorText(h)).toBe("My text");
			void discard(h);
			expect(count(h, "discard")).toBe(2);
		},
	);
});

describe("one change of a draft at a time", () => {
	it("discards nothing during a save or before its outcome is known", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void press(h);
		await discard(h);
		await h.waiting("save").fail();
		expect(ready(h).save).toBe("checking");
		await discard(h);
		await h.waiting("list").fail();
		expect(ready(h).save).toBe("unknown");
		await discard(h);
		expect(count(h, "discard")).toBe(0);
	});

	it("saves nothing during a discard or before its outcome is known", async () => {
		const h = await opened();
		const save = async (): Promise<void> => {
			await h.controller.saveAgain();
			ready(h).editor.type("My text");
			expect(ready(h).editor.getSnapshot().saving).toBe(true);
			await press(h);
			await h.controller.keepMine();
		};
		void discard(h);
		await save();
		await h.waiting("discard").fail();
		await save();
		await h.waiting("list").fail();
		expect(ready(h).discard).toBe("unknown");
		await save();
		expect(count(h, "save")).toBe(0);
		h.controller.retry();
		await answerReading(h, { current: current(2) });
		ready(h).editor.type("My text");
		void press(h);
		expect(h.waiting("save").args[1]).toEqual({ expectedRev: 2, content: content("My text") });
	});

	it.each(["PENDING_APPROVAL", "APPROVED", "SENDING"] as const)(
		"discards nothing while a send is %s",
		async (state) => {
			const h = await opened({ current: current(2), items: [proposal(70, state, { rev: 2 })] });
			await discard(h);
			expect(count(h, "discard")).toBe(0);
			expect(ready(h).discard).toBe("idle");
		},
	);

	it("asks for no send during a discard, but does after one that failed", async () => {
		const h = await opened();
		const ask = (): Promise<void> =>
			h.requests.ask(DRAFT, { expectedRev: 2, schedule: { kind: "now" } });
		void discard(h);
		await ask();
		await h.waiting("discard").fail();
		await ask();
		expect(h.names()).not.toContain("send");
		await answerReading(h, { current: current(2) });
		expect(ready(h).discard).toBe("failed");
		void ask();
		expect(h.names()).toContain("send");
	});
});

describe("a discard without an answer", () => {
	const lost: readonly (readonly [string, (h: Harness) => Promise<void>])[] = [
		...(
			[
				"UNAVAILABLE",
				"CLIENT_UNAVAILABLE",
				"CLIENT_INVALID_RESPONSE",
				"CLIENT_ABORTED",
			] as const satisfies readonly ApiClientErrorCode[]
		).map(
			(code) =>
				[code, (h: Harness) => h.waiting("discard").fail(new ApiClientError(code))] as const,
		),
		["an unknown error", (h) => h.waiting("discard").fail()],
		["a malformed answer", (h) => h.waiting("discard").answer({ outcome: "discarded" })],
		[
			"an answer about another draft",
			(h) =>
				h.waiting("discard").answer({
					outcome: "discarded",
					current: current(2, undefined, undefined, { id: OTHER_DRAFT, state: "discarded" }),
				}),
		],
	];

	async function losing(lose: (h: Harness) => Promise<void> = (h) => h.waiting("discard").fail()) {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		await lose(h);
		expect(ready(h)).toMatchObject({ discard: "checking", changed: true });
		return h;
	}

	it.each(lost)("isn't repeated after %s when the hub did it", async (_name, lose) => {
		const h = await losing(lose);
		await discard(h);
		await answerReading(h, { current: ended("discarded") });
		expect(ready(h)).toMatchObject({ discard: "discarded", changed: false, unsaved: false });
		await discard(h);
		expect(count(h, "discard")).toBe(1);
	});

	it("can be repeated once the hub is known to still have the draft", async () => {
		const h = await losing();
		await answerReading(h, { current: current(2) });
		expect(ready(h)).toMatchObject({ discard: "failed", changed: true });
		void discard(h);
		expect(count(h, "discard")).toBe(2);
		expect(ready(h).discard).toBe("discarding");
	});

	it.each([
		["a newer revision", { current: current(3, "Their text", "agent") }, "conflict"],
		["a draft that was sent", { current: ended("sent") }, "conflict"],
		["a send that waits", { current: current(2), items: [waits()] }, "waiting"],
		[
			"an approved send",
			{ current: current(2), items: [proposal(70, "SCHEDULED", { rev: 2 })] },
			"locked",
		],
	] as const)("wasn't taken when the hub has %s", async (_name, state, outcome) => {
		const h = await losing();
		await answerReading(h, state);
		expect(ready(h)).toMatchObject({ discard: outcome, changed: true });
		expect(editorText(h)).toBe("My text");
	});

	it("allows no other one while nobody knows, and asks again on request", async () => {
		const h = await losing();
		await h.waiting("list").fail();
		expect(ready(h)).toMatchObject({ discard: "unknown", refresh: "failed" });
		await discard(h);
		expect(count(h, "discard")).toBe(1);
		h.controller.retry();
		expect(ready(h).discard).toBe("checking");
		await answerReading(h, { current: ended("discarded") });
		expect(ready(h)).toMatchObject({ discard: "discarded", unsaved: false });
	});

	it("isn't judged by a reading that began before it ended", async () => {
		const h = await opened();
		event(h);
		void discard(h);
		await h.waiting("discard").fail();
		await answerReading(h, { current: current(2) });
		expect(ready(h).discard).toBe("checking");
		await answerReading(h, { current: ended("discarded") });
		expect(ready(h).discard).toBe("discarded");
	});

	it("is settled by an event when the request itself never ends", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		event(h);
		await answerReading(h, { current: ended("discarded") });
		expect(ready(h)).toMatchObject({ discard: "discarded", unsaved: false });
		await h.waiting("discard").fail();
		expect(ready(h).discard).toBe("discarded");
		expect(h.openCalls()).toEqual([]);
	});

	it("is settled when the owner comes back to the conversation", async () => {
		const h = await losing();
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		h.controller.open(ACCOUNT, CONVERSATION);
		for (const call of h.openCalls().slice(0, -1)) await call.fail();
		await answerReading(h, { current: ended("discarded") });
		expect(ready(h)).toMatchObject({ discard: "discarded", changed: false, unsaved: false });
	});
});

describe("leaving during a discard", () => {
	it("drops the text of a draft that left the screen, and reads nothing for it", async () => {
		const h = await opened();
		ready(h).editor.type("My text");
		void discard(h);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		await answerReading(h, { current: null });
		expect(h.controller.getSnapshot().left).toHaveLength(1);
		await h.waiting("discard").answer(DISCARDED);
		expect(h.controller.getSnapshot()).toMatchObject({ status: "none", left: [], unsaved: false });
		expect(h.openCalls()).toEqual([]);
	});

	it("still allows no second one when the owner comes back", async () => {
		const h = await opened();
		void discard(h);
		h.controller.open(ACCOUNT, OTHER_CONVERSATION);
		h.controller.open(ACCOUNT, CONVERSATION);
		for (const call of h
			.openCalls()
			.filter(({ name }) => name === "list")
			.slice(0, -1))
			await call.fail();
		await answerReading(h, { current: current(2) });
		expect(ready(h).discard).toBe("discarding");
		await discard(h);
		expect(count(h, "discard")).toBe(1);
		await h.waiting("discard").answer(DISCARDED);
		expect(ready(h)).toMatchObject({ discard: "discarded", draft: { state: "discarded" } });
	});

	it("aborts the request on closing, waits for it and starts nothing afterwards", async () => {
		const h = await opened();
		void discard(h);
		const request = h.waiting("discard");
		let closed = false;
		const closing = h.controller.close().then(() => {
			closed = true;
		});
		expect(request.signal.aborted).toBe(true);
		await settled();
		expect(closed).toBe(false);
		await request.fail();
		await closing;
		await discard(h);
		expect(h.openCalls()).toEqual([]);
		expect(count(h, "discard")).toBe(1);
	});
});
