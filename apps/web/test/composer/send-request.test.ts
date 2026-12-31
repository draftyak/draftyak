import { ApiClientError } from "@draftyak/client";
import { type OutboxItem, type OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import type { DraftSendRequest, SendRefusal } from "@draftyak/protocol/inbox-api";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftComposer } from "../../src/composer/DraftComposer.tsx";
import { DraftPane, type DraftPaneProps } from "../../src/composer/DraftPane.tsx";
import { createSendRequests } from "../../src/composer/send-request.ts";
import { approvalsHarness, closeApprovals } from "../approvals/approvals-fixture.ts";
import {
	ACCOUNT,
	answerReading,
	type Call,
	CONVERSATION,
	closeHarnesses,
	content,
	current,
	DRAFT,
	type Harness,
	type HubState,
	harness,
	id,
	OTHER_CONVERSATION,
	OTHER_DRAFT,
	proposal,
	ready,
	sent,
	settled,
} from "./draft-fixtures.ts";

const ZONE = "America/Chicago";
const WALL = "2027-01-01T10:00";
const INSTANT = Date.UTC(2027, 0, 1, 16);
const TIME = "2027-01-01 10:00 (America/Chicago, UTC-06:00)";
const AT = {
	kind: "at",
	notBefore: INSTANT,
	zone: ZONE,
	localWallTime: "2027-01-01T10:00-06:00",
	latenessSec: 3600,
	holdIfNewInbound: true,
};
const NOW = { expectedRev: 2, schedule: { kind: "now" } };
const waits = (rev = 2) => proposal(70, "PENDING_APPROVAL", { rev });

function pane(h: Harness, props: Partial<DraftPaneProps> = {}) {
	return createElement(DraftPane, {
		controller: h.controller,
		accountId: ACCOUNT,
		conversationId: CONVERSATION,
		sendRequests: h.requests,
		ownerZone: ZONE,
		renderInbox: (composer) =>
			composer.status === "ready" ? createElement(DraftComposer, composer.props) : null,
		...props,
	});
}

const answered = (h: Harness, state: HubState): Promise<void> => act(() => answerReading(h, state));
const reply = (h: Harness, value: unknown): Promise<void> =>
	act(() => h.waiting("send").answer(value));
const event = (h: Harness): void =>
	act(() => {
		void h.controller.refetch(new AbortController().signal).catch(() => {});
	});

async function shown(
	state: HubState = { current: current(2) },
	props?: Partial<DraftPaneProps>,
): Promise<Harness> {
	const h = harness();
	render(pane(h, props));
	await answered(h, state);
	return h;
}

const panel = (): HTMLElement => screen.getByRole("region", { name: "Send this reply" });
const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });
const now = (): HTMLButtonElement => button("Ask to send now");
const later = (): HTMLButtonElement => button("Ask to send at a chosen time");
const press = (target: HTMLElement): void => {
	target.focus();
	fireEvent.click(target);
};
const off = (target: HTMLElement): boolean => target.getAttribute("aria-disabled") === "true";
const why = (target: HTMLElement): string =>
	(target.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((name) => document.getElementById(name)?.textContent ?? "")
		.join(" ")
		.trim();
// The time field has a status of its own once a time is chosen.
const news = (): string | null | undefined =>
	panel().querySelector('p[role="status"]')?.textContent;
const problem = (): string | null | undefined => within(panel()).queryByRole("alert")?.textContent;
const sends = (h: Harness): readonly Call[] => h.calls.filter(({ name }) => name === "send");
const body = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: "Draft body" });
const write = (value: string): void => {
	body().focus();
	fireEvent.change(body(), { target: { value } });
};
const timeField = (): HTMLElement => screen.getByLabelText("Local date and time");
const choose = (wall = WALL): void => {
	fireEvent.change(timeField(), { target: { value: wall } });
	fireEvent.keyDown(timeField(), { key: "Enter" });
};

const waiting = (time: string, before = "Nothing has been sent."): string =>
	`${before} Revision 2 waits for your approval in the trusted window of the desktop app. ${time} If you change the reply and save it, this request is withdrawn.`;
const TIME_ELSEWHERE = "If you chose a time for it, the desktop app shows that time.";
const AFTER_APPROVAL = "It goes out after your approval.";
const WAITING = waiting(TIME_ELSEWHERE);
const WAITING_NOW = waiting(AFTER_APPROVAL);
const WAITING_AT = waiting(`It's planned for ${TIME}.`);
const WAITING_UNREAD = WAITING_NOW.replace("Nothing has been sent. ", "");
const REJECTED = "Revision 2 wasn't sent, because the request was rejected.";
const EARLIER = "An earlier send of this reply may have gone out.";
const TWICE =
	"Look among your sent messages before you ask again, so that it doesn't go out twice.";
const UNSURE = `${EARLIER} Look among your sent messages before you approve this one.`;
const UNCONFIRMED = `The hub couldn't confirm whether revision 2 was sent, so it may have gone out. ${TWICE}`;
const inPanel = (): readonly HTMLElement[] => within(panel()).queryAllByRole("button");
const LOST = /^The hub didn't answer, so it isn't clear whether it took your request\./;

afterEach(async () => {
	cleanup();
	await closeHarnesses();
	await closeApprovals();
});

describe("asking for a send", () => {
	it("sends one request for one press and then says that the send waits", async () => {
		const h = await shown();
		expect(off(now())).toBe(false);
		press(now());
		press(now());
		expect(sends(h).map(({ args }) => args)).toEqual([[DRAFT, NOW]]);
		expect(news()).toBe("Asking the hub.");
		expect(off(now())).toBe(true);
		await reply(h, { kind: "waiting", item: waits() });
		expect(news()).toBe(WAITING_NOW);
		expect(problem()).toBeUndefined();
		expect(off(now())).toBe(true);
		expect(off(later())).toBe(true);
		expect(document.activeElement).toBe(now());
		press(now());
		expect(sends(h)).toHaveLength(1);
		expect(h.openCalls()).toEqual([]);
	});

	it("asks for a chosen time with its zone, one hour of lateness and the hold", async () => {
		const h = await shown();
		expect(off(later())).toBe(true);
		expect(why(later())).toBe("No time is chosen yet.");
		press(later());
		expect(sends(h)).toEqual([]);
		choose();
		expect(why(later())).toBe(`Chosen: ${TIME}.`);
		press(later());
		expect(sent(h.waiting("send"))).toEqual({ expectedRev: 2, schedule: AT });
		await reply(h, { kind: "waiting", item: waits() });
		expect(news()).toBe(WAITING_AT);
		expect(document.activeElement).toBe(later());
		event(h);
		await answered(h, { current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING_AT);
		event(h);
		const another = proposal(71, "PENDING_APPROVAL", { rev: 2 });
		await answered(h, { current: current(2), items: [another] });
		expect(news()).toBe(WAITING);
	});

	it("takes over the lateness and the hold that the owner chose", async () => {
		const h = await shown();
		choose();
		const lateness = screen.getByRole("combobox", { name: "It may go out late by up to" });
		expect(
			within(lateness)
				.getAllByRole("option")
				.map((row) => row.textContent),
		).toEqual(["15 minutes", "1 hour", "4 hours", "1 day"]);
		fireEvent.change(lateness, { target: { value: "14400" } });
		fireEvent.click(screen.getByRole("checkbox", { name: "Hold it if a new message arrives" }));
		press(later());
		expect(sent(h.waiting("send"))).toEqual({
			expectedRev: 2,
			schedule: { ...AT, latenessSec: 14400, holdIfNewInbound: false },
		});
	});

	it("doesn't ask for a time that was changed after it was chosen", async () => {
		const h = await shown();
		choose();
		fireEvent.change(timeField(), { target: { value: "2027-01-01T11:00" } });
		expect(off(later())).toBe(true);
		press(later());
		expect(sends(h)).toEqual([]);
	});

	it("gives up the chosen time when the owner's zone changes", async () => {
		const h = harness();
		const { rerender } = render(pane(h));
		await answered(h, { current: current(2) });
		choose();
		expect(off(later())).toBe(false);
		rerender(pane(h, { ownerZone: "Europe/Berlin" }));
		expect(off(later())).toBe(true);
		press(later());
		expect(sends(h)).toEqual([]);
	});

	it("offers no time without the owner's zone, but still a send now", async () => {
		const h = await shown(undefined, { ownerZone: null });
		expect(screen.queryByText("Choose a time")).toBeNull();
		expect(within(panel()).getByText(/^Your time zone isn't loaded yet/)).toBeDefined();
		press(now());
		await reply(h, { kind: "waiting", item: waits() });
		expect(news()).toBe(WAITING_NOW);
	});

	it("works with native controls in a sensible order", async () => {
		await shown();
		const controls = panel().querySelectorAll<HTMLElement>("button,summary,input,select");
		expect(
			[...controls].map((element) => element.textContent || element.getAttribute("type")),
		).toEqual([
			"Ask to send now",
			"Choose a time",
			"datetime-local",
			"Use this time",
			"15 minutes1 hour4 hours1 day",
			"checkbox",
			"Ask to send at a chosen time",
		]);
		for (const element of controls) {
			expect(element.getAttribute("tabindex")).toBeNull();
			expect(element.matches(":disabled")).toBe(false);
		}
	});
});

describe("only the saved reply", () => {
	it("can't be sent while there is unsaved text, and saves nothing by itself", async () => {
		const h = await shown();
		write("My text");
		press(now());
		expect(off(now())).toBe(true);
		expect(why(now())).toContain("Save your text first. Only the saved reply can be sent.");
		expect(document.activeElement).toBe(now());
		expect(h.openCalls()).toEqual([]);
	});

	it("can't be sent during a save or before its outcome is known", async () => {
		const h = await shown();
		write("My text");
		press(button("Save draft"));
		press(now());
		expect(why(now())).toContain("Wait until your text is saved.");
		await act(() => h.waiting("save").fail());
		expect(why(now())).toContain("Wait until your text is saved.");
		await act(() => h.waiting("list").fail());
		press(now());
		expect(why(now())).toContain("Wait until your text is saved.");
		expect(sends(h)).toEqual([]);
	});

	it("can't be sent during a discard or before its outcome is known", async () => {
		const h = await shown();
		act(() => void h.controller.discard(DRAFT, 2));
		press(now());
		expect(why(now())).toContain("Wait until it's clear whether the reply was discarded.");
		await act(() => h.waiting("discard").fail());
		await act(() => h.waiting("list").fail());
		press(now());
		expect(why(now())).toContain("Wait until it's clear whether the reply was discarded.");
		expect(sends(h)).toEqual([]);
	});

	it("can't be sent while two texts are open, and then goes out as the one that was saved", async () => {
		const h = await shown();
		write("My text");
		event(h);
		await answered(h, { current: current(3, "Their text", "agent") });
		press(now());
		expect(why(now())).toContain("Decide first which text to keep.");
		expect(sends(h)).toEqual([]);
		press(button("Save my text on top of revision 3"));
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(4, "My text") }));
		press(now());
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 4 });
	});

	it.each(["APPROVED", "SCHEDULED", "SENDING", "RETRY_WAIT", "UNKNOWN"] as const)(
		"can't be sent while a send that is %s holds it",
		async (state) => {
			const h = await shown({ current: current(2), items: [proposal(60, state)] });
			press(now());
			expect(why(now())).toContain("An approved send holds this reply");
			expect(sends(h)).toEqual([]);
		},
	);

	it("is only asked for as the revision and the draft on the screen", async () => {
		const h = await shown();
		const request = NOW as DraftSendRequest;
		await h.requests.ask(DRAFT, { ...request, expectedRev: 1 });
		await h.requests.ask(OTHER_DRAFT, request);
		await h.requests.ask(DRAFT, { expectedRev: 2, schedule: { kind: "at" } } as DraftSendRequest);
		await h.requests.tryAgain(DRAFT);
		expect(sends(h)).toEqual([]);
	});

	it.each([
		["sent", "This reply was sent."],
		["discarded", "This reply was discarded, so it can't be sent."],
	] as const)("isn't offered for a draft that is %s", async (state, words) => {
		const h = await shown();
		write("My text");
		event(h);
		await answered(h, { current: current(2, undefined, undefined, { state }) });
		expect(news()).toBe(words);
		expect(inPanel()).toEqual([]);
	});

	it("isn't asked for by the second click of a double click, or by a key held down", async () => {
		const h = await shown();
		fireEvent.click(now(), { detail: 1 });
		await reply(h, { kind: "conflict", current: current(3, "Their text", "agent") });
		fireEvent.click(now(), { detail: 2 });
		expect(sends(h)).toHaveLength(1);
		expect(fireEvent.keyDown(now(), { key: "Enter", repeat: true })).toBe(false);
		expect(fireEvent.keyDown(now(), { key: "Enter" })).toBe(true);
		expect(fireEvent.keyDown(timeField(), { key: "Tab", repeat: true })).toBe(true);
		fireEvent.click(now(), { detail: 1 });
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 3 });
	});
});

describe("a request without an answer", () => {
	async function lost(way: () => void = () => press(now())): Promise<Harness> {
		const h = await shown();
		choose();
		way();
		await act(() => h.waiting("send").fail(new ApiClientError("CLIENT_UNAVAILABLE")));
		expect(problem()).toMatch(LOST);
		return h;
	}

	it("is repeated word for word, and nothing else can be asked before", async () => {
		const h = await lost(() => press(later()));
		expect(document.activeElement).toBe(later());
		press(now());
		press(later());
		expect(sends(h)).toHaveLength(1);
		for (const name of ["Local date and time", "It may go out late by up to"])
			expect(screen.getByLabelText(name).matches(":disabled")).toBe(true);
		press(button("Try again"));
		expect(document.activeElement).toBe(panel());
		expect(sends(h)).toHaveLength(2);
		const [first, second] = sends(h).map(({ args }) => JSON.stringify(args));
		expect(second).toBe(first);
		expect(first).toBe(JSON.stringify([DRAFT, { expectedRev: 2, schedule: AT }]));
		expect(news()).toBe("Asking the hub.");
		await reply(h, { kind: "waiting", item: waits() });
		await answered(h, { current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING_AT);
		expect(problem()).toBeUndefined();
	});

	it.each([
		["the same request", 2],
		["one for a changed reply", 3],
	] as const)(
		"never says that nothing was sent before the page has read again, after %s",
		async (_name, rev) => {
			const h = await lost();
			const saved = rev === 2 ? current(2) : current(3, "My text");
			if (rev === 2) press(button("Try again"));
			else {
				write("My text");
				press(button("Save draft"));
				await act(() => h.waiting("save").answer({ outcome: "saved", current: saved }));
				press(now());
			}
			// The lost request had made a send, which was approved and may have gone out.
			const first = proposal(70, "NEEDS_REAPPROVAL", { rev: 2, stateReason: "not_found" });
			const second = proposal(71, "PENDING_APPROVAL", { rev });
			await reply(h, { kind: "waiting", item: second });
			expect(news()).toBe("Asking the hub.");
			await answered(h, { current: saved, items: [second, first] });
			expect(news()).toBe(waiting(AFTER_APPROVAL, UNSURE).replace("Revision 2", `Revision ${rev}`));
			expect(h.openCalls()).toEqual([]);
		},
	);

	it("doesn't say it either after a reading that failed", async () => {
		const h = await lost();
		press(button("Try again"));
		await reply(h, { kind: "waiting", item: waits() });
		await act(() => h.waiting("list").fail());
		expect(news()).toBe(WAITING_UNREAD);
		press(button("Refresh the draft again"));
		expect(news()).toBe(WAITING_UNREAD);
		await answered(h, { current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING_NOW);
		event(h);
		await act(() => h.waiting("list").fail());
		expect(news()).toBe(WAITING_NOW);
	});

	it("can be repeated again, also with unsaved text", async () => {
		const h = await lost();
		press(button("Try again"));
		await act(() => h.waiting("send").answer({ kind: "waiting" }));
		expect(problem()).toMatch(LOST);
		write("My text");
		press(button("Try again"));
		await reply(h, { kind: "refused", reason: "UNAVAILABLE" });
		expect(sends(h)).toHaveLength(3);
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});

	it.each([
		["another draft's send", { kind: "waiting", item: { ...waits(), draftId: OTHER_DRAFT } }],
		["another revision's send", { kind: "waiting", item: waits(1) }],
		["another account's send", { kind: "waiting", item: { ...waits(), accountId: id(21) } }],
		["a send that doesn't wait", { kind: "waiting", item: proposal(70, "APPROVED", { rev: 2 }) }],
		[
			"another draft",
			{ kind: "conflict", current: current(3, "Text", "owner", { id: OTHER_DRAFT }) },
		],
		[
			"another account's draft",
			{ kind: "conflict", current: current(3, "Text", "owner", { accountId: id(21) }) },
		],
		[
			"another conversation's draft",
			{
				kind: "conflict",
				current: current(3, "Text", "owner", { conversationId: OTHER_CONVERSATION }),
			},
		],
	])("is what an answer with %s counts as", async (_name, answer) => {
		const h = await shown();
		press(now());
		await reply(h, answer);
		expect(problem()).toMatch(LOST);
		expect(ready(h).waiting).toBeNull();
	});

	it("is settled when the draft shows the send", async () => {
		const h = await lost();
		event(h);
		await answered(h, { current: current(2) });
		expect(problem()).toMatch(LOST);
		event(h);
		await answered(h, { current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING);
		expect(problem()).toBeUndefined();
		event(h);
		await answered(h, { current: current(2), items: [proposal(70, "REJECTED", { rev: 2 })] });
		expect(problem()).toBeUndefined();
		expect(off(now())).toBe(false);
	});

	it("is settled by the end of the send that it had made", async () => {
		const h = await lost();
		event(h);
		await answered(h, { current: current(2), items: [proposal(70, "REJECTED", { rev: 2 })] });
		expect(problem()).toBeUndefined();
		expect(news()).toBe(REJECTED);
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(off(now())).toBe(false);
	});

	it("is settled at once when the page already saw how its send ended", async () => {
		const h = await shown();
		press(now());
		for (const state of ["PENDING_APPROVAL", "REJECTED"] as const) {
			event(h);
			await answered(h, { current: current(2), items: [proposal(70, state, { rev: 2 })] });
		}
		await act(() => h.waiting("send").fail(new ApiClientError("CLIENT_UNAVAILABLE")));
		expect(problem()).toBeUndefined();
		expect(news()).toBe(REJECTED);
		expect(off(now())).toBe(false);
	});

	it.each([
		["that was there before", { rev: 2 }, true],
		["of another revision", { rev: 1 }, false],
		["of an agent", { rev: 2, proposedBy: { kind: "agent", id: id(91) } }, false],
	])("isn't settled by the end of a send %s", async (_name, overrides, before) => {
		const over = [proposal(60, "REJECTED", overrides)];
		const h = await shown({ current: current(2), items: before ? over : [] });
		press(now());
		await act(() => h.waiting("send").fail());
		event(h);
		await answered(h, { current: current(2), items: over });
		expect(problem()).toMatch(LOST);
		expect(news()).toBe("");
	});

	it("is settled by a newer revision", async () => {
		const h = await lost();
		event(h);
		await answered(h, { current: current(3) });
		expect(problem()).toBeUndefined();
		press(now());
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 3 });
	});
});

describe("a request after a send that the page still followed", () => {
	it.each([
		["lost", (h: Harness) => h.waiting("send").fail(), LOST],
		[
			"refused",
			(h: Harness) => h.waiting("send").answer({ kind: "refused", reason: "UNAVAILABLE" }),
			/^The hub couldn't prepare this send/,
		],
	] as const)("isn't settled by that send's end when it is %s", async (_name, end, words) => {
		const h = await shown({ current: current(2), items: [waits()] });
		write("My text");
		press(button("Save draft"));
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		press(now());
		await act(() => end(h));
		event(h);
		const items = [proposal(70, "SUPERSEDED", { rev: 2 })];
		await answered(h, { current: current(3, "My text"), items });
		expect(problem()).toMatch(words);
		expect(news()).toBe("");
	});
});

describe("a conflict", () => {
	it("shows the newer revision and asks for that one only on another press", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "conflict", current: current(3, "Their text", "agent") });
		expect(body().value).toBe("Their text");
		expect(news()).toBe(
			"Revision 3 (Agent) came first, so nothing was asked. Look at it before you ask again.",
		);
		expect(document.activeElement).toBe(now());
		expect(h.openCalls()).toEqual([]);
		press(now());
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 3 });
	});

	it("is said about the revision that came first and about no later one", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "conflict", current: current(3, "Their text", "agent") });
		expect(news()).toMatch(/^Revision 3 \(Agent\) came first/);
		event(h);
		await answered(h, { current: current(4, "Later text", "agent") });
		expect(news()).toBe("");
	});

	it("keeps the text that was typed meanwhile", async () => {
		const h = await shown();
		press(now());
		write("My text");
		await reply(h, { kind: "conflict", current: current(3, "Their text", "agent") });
		expect(body().value).toBe("My text");
		expect(ready(h)).toMatchObject({ changed: true, superseded: true });
		expect(why(now())).toContain("Decide first which text to keep.");
	});

	it("says that the draft was sent elsewhere, and keeps the keyboard there", async () => {
		const h = await shown();
		press(now());
		const status = panel().querySelector('p[role="status"]');
		const ended = current(2, undefined, undefined, { state: "sent" });
		await reply(h, { kind: "conflict", current: ended });
		expect(ready(h).draft.state).toBe("sent");
		expect(panel().querySelector('p[role="status"]')).toBe(status);
		expect(news()).toBe("This reply was sent.");
		expect(inPanel()).toEqual([]);
		expect(document.activeElement?.textContent).toBe("Send this reply");
	});

	it("doesn't go back to an older revision for a late answer", async () => {
		const h = await shown();
		press(now());
		event(h);
		await answered(h, { current: current(4, "Newest text", "agent") });
		await reply(h, { kind: "conflict", current: current(3, "Their text", "ai") });
		expect(body().value).toBe("Newest text");
		expect(news()).toMatch(/^Revision 4 \(Agent\) came first/);
	});
});

describe("a refusal", () => {
	const REASONS: Readonly<Record<SendRefusal, RegExp>> = {
		DRAFT_LOCKED: /already has a send .* change the reply and save it\.$/,
		FLAGS_CHANGED: /new warning .* Save the reply again, look at its warnings, then ask again\.$/,
		MAIL_MISSING: /isn't stored at the hub, .* Copy your text into a reply to another message\.$/,
		MAIL_PROCESSING: /still reading the message .* answers\. Ask again in a few minutes\.$/,
		ACCOUNT_READ_ONLY: /^When you asked, .* only allowed to read\. You can ask again once/,
		ACCOUNT_INACTIVE: /^When you asked, .* paused, .* or signed out\. You can ask again once/,
		RECIPIENT_MISSING: /has no recipient\. It needs one before it can be sent/,
		BCC_UNSUPPORTED: /Bcc can't be sent yet\. The recipient has to be removed first/,
		ATTACHMENTS_UNAVAILABLE: /attached file isn't stored .* has to be attached again/,
		CONTENT_UNSUPPORTED:
			/can't be sent as it is, .* Change it and save the reply, then ask again\.$/,
		SCHEDULE_TIME_INVALID: /Choose a full minute between one minute and 30 days from now\.$/,
		LOCAL_TIME_MISMATCH: /local time doesn't exist .* Choose the time again\.$/,
		SCHEDULE_LIMIT: /^When you asked, .* had 100 scheduled sends .* or ask again when one/,
		SCHEDULING_UNAVAILABLE: /^When you asked, .* times in your time zone\. You can still ask/,
		UNAVAILABLE: /^The hub couldn't prepare this send\. Try again later\.$/,
	};
	const GENERAL = "The hub refused this request, so nothing was asked. Try again later.";

	it.each(Object.entries(REASONS))(
		"explains %s and allows another request",
		async (reason, text) => {
			const h = await shown();
			press(now());
			await reply(h, { kind: "refused", reason });
			expect(problem()).toMatch(text);
			expect(document.activeElement).toBe(now());
			expect(news()).toBe("");
			if (reason === "DRAFT_LOCKED") await answered(h, { current: current(2) });
			expect(h.openCalls()).toEqual([]);
			press(now());
			expect(problem()).toBeUndefined();
			expect(sends(h).map(({ args }) => args)).toEqual([
				[DRAFT, NOW],
				[DRAFT, NOW],
			]);
		},
	);

	it.each([
		[
			"a reason that this page doesn't know",
			(call: Call) => call.answer({ kind: "refused", reason: "NEW" }),
		],
		...(["INVALID_REQUEST", "FORBIDDEN", "NOT_FOUND", "CLIENT_INVALID_REQUEST"] as const).map(
			(code) => [code, (call: Call) => call.fail(new ApiClientError(code))] as const,
		),
	] as const)(
		"gives a general sentence for %s and reads the draft again",
		async (_name, refuse) => {
			const h = await shown();
			press(now());
			await act(() => refuse(h.waiting("send")));
			expect(problem()).toBe(GENERAL);
			await answered(h, { current: current(2) });
			expect(problem()).toBe(GENERAL);
			expect(document.body.textContent).not.toMatch(/FORBIDDEN|INVALID|NOT_FOUND|\bNEW\b/);
		},
	);

	it("lets the owner save the same text again to see a new warning", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "refused", reason: "FLAGS_CHANGED" });
		press(button("Save the reply again"));
		expect(document.activeElement).toBe(panel());
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 2, content: content("Saved text 2") });
		expect(ready(h)).toMatchObject({ save: "saving", changed: false, unsaved: false });
		expect(screen.queryByRole("button", { name: "Save the reply again" })).toBeNull();
		await act(() =>
			h.waiting("save").answer({ outcome: "saved", current: current(3, "Saved text 2") }),
		);
		expect(problem()).toBeUndefined();
		press(now());
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 3 });
	});

	it("says when the hub refuses to save the same text again", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "refused", reason: "FLAGS_CHANGED" });
		press(button("Save the reply again"));
		await act(() => h.waiting("save").fail(new ApiClientError("FORBIDDEN")));
		await answered(h, { current: current(2) });
		expect(screen.getByText("The hub refused to save this reply again.")).toBeDefined();
	});

	it("shows the other send that is in the way", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "refused", reason: "DRAFT_LOCKED" });
		await answered(h, { current: current(2), items: [waits()] });
		expect(problem()).toMatch(REASONS.DRAFT_LOCKED);
		expect(news()).toBe(WAITING);
		expect(off(now())).toBe(true);
	});

	it.each(["PENDING_APPROVAL", "SCHEDULED"] as const)(
		"goes away with the other send, which was %s",
		async (state) => {
			const h = await shown();
			press(now());
			await reply(h, { kind: "refused", reason: "DRAFT_LOCKED" });
			await answered(h, { current: current(2), items: [proposal(70, state, { rev: 2 })] });
			expect(problem()).toMatch(REASONS.DRAFT_LOCKED);
			event(h);
			await answered(h, { current: current(2), items: [proposal(70, "CANCELLED", { rev: 2 })] });
			expect(problem()).toBeUndefined();
			expect(news()).toBe("Revision 2 wasn't sent, because the send was cancelled.");
			expect(off(now())).toBe(false);
		},
	);

	it("goes away when there is no other send any more", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "refused", reason: "DRAFT_LOCKED" });
		expect(problem()).toMatch(REASONS.DRAFT_LOCKED);
		await answered(h, { current: current(2) });
		expect(problem()).toBeUndefined();
		expect(news()).toBe("");
	});

	it("offers no second save of the same text next to a changed one", async () => {
		const h = await shown();
		press(now());
		await reply(h, { kind: "refused", reason: "FLAGS_CHANGED" });
		write("My text");
		expect(screen.queryByRole("button", { name: "Save the reply again" })).toBeNull();
	});
});

describe("the owner's next step for a send", () => {
	const OPEN = "Open the trusted window";
	const step = (): string | null | undefined =>
		panel().querySelector('.send-steps [role="status"]')?.textContent;
	const steps = (): readonly (string | null)[] =>
		[...panel().querySelectorAll(".send-steps button")].map(({ textContent }) => textContent);
	const approved = proposal(70, "APPROVED", { rev: 2, updatedAt: 1000, notBefore: 11_000 });

	it("leads to the window that approves it and then shows what the hub says", async () => {
		const { approvals, openReview } = approvalsHarness();
		const h = await shown(undefined, { approvals });
		expect(steps()).toEqual([]);
		press(now());
		await reply(h, { kind: "waiting", item: waits() });
		expect(steps()).toEqual([OPEN]);
		await act(async () => press(button(OPEN)));
		expect(openReview).toHaveBeenCalledExactlyOnceWith(
			{ kind: "send", ids: [waits().id] },
			expect.any(AbortSignal),
		);
		// How to withdraw the request stands in the panel's own text.
		expect(step()).toBe(
			"The trusted window opened. You approve this send there. Without your approval it doesn't go out.",
		);
		expect(news()).toBe(WAITING_NOW);
		event(h);
		await answered(h, { current: current(2), items: [approved] });
		expect(step()).toBe("This send is approved. You can take it back for a moment.");
		expect(steps()).toEqual(["Take back"]);
		expect(document.activeElement?.textContent).toBe("Send this reply");
	});

	it.each<[OutboxState, object, string]>([
		["REJECTED", {}, REJECTED],
		["EXPIRED", {}, "Revision 2 wasn't sent, because it wasn't approved in time."],
		["SUPERSEDED", {}, "Another request took the place of the one for revision 2."],
		[
			"NEEDS_REAPPROVAL",
			{ stateReason: "policy" },
			"Revision 2 wasn't sent, because the rules for sending changed. To send it, ask again and approve it again.",
		],
		["NEEDS_REAPPROVAL", { stateReason: "not_found" }, UNCONFIRMED],
		["SENT", {}, "This reply was sent."],
	])("ends with the send: %s %j", async (state, change, text) => {
		const { approvals } = approvalsHarness();
		const h = await shown({ current: current(2), items: [waits()] }, { approvals });
		await act(async () => press(button(OPEN)));
		event(h);
		const over = current(2, undefined, undefined, { state: state === "SENT" ? "sent" : "open" });
		await answered(h, { current: over, items: [proposal(70, state, { rev: 2, ...change })] });
		expect(news()).toBe(text);
		expect(steps()).toEqual([]);
		expect(document.activeElement?.textContent).toBe("Send this reply");
	});

	it("takes an approved send back and has the reply read again", async () => {
		const { approvals, cancelOutboxItem, onNews } = approvalsHarness();
		const h = await shown({ current: current(2), items: [approved] }, { approvals });
		await act(async () => press(button("Take back")));
		expect(cancelOutboxItem.mock.calls.map(([outboxId]) => outboxId)).toEqual([approved.id]);
		expect(step()).toBe("This send was taken back, so it doesn't go out.");
		expect(onNews).toHaveBeenCalledOnce();
		event(h);
		await answered(h, { current: current(2), items: [proposal(70, "CANCELLED", { rev: 2 })] });
		expect(news()).toBe("Revision 2 wasn't sent, because the send was cancelled.");
		expect(steps()).toEqual([]);
		expect(off(now())).toBe(false);
	});

	it("names the app in a browser and offers no button for the window", async () => {
		const { approvals } = approvalsHarness("browser");
		await shown({ current: current(2), items: [waits()] }, { approvals });
		expect(steps()).toEqual([]);
		expect(
			within(panel()).getByText(
				"This page can't open that window. Approve this send in the DraftYak app, on a computer that your hub has confirmed.",
			),
		).toBeDefined();
	});
});

describe("a send that waits", () => {
	it("is known after a reload, and no second one is offered", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING);
		press(now());
		await act(async () => {
			await h.requests.ask(DRAFT, NOW as DraftSendRequest);
		});
		expect(sends(h)).toEqual([]);
		expect(body().readOnly).toBe(false);
	});

	it("doesn't count for another revision or in another state", async () => {
		const h = await shown({
			current: current(2),
			items: [waits(1), proposal(60, "REJECTED", { rev: 2 })],
		});
		expect(ready(h).waiting).toBeNull();
		expect(off(now())).toBe(false);
	});

	it("is withdrawn by a saved change, which can then be sent", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		write("My text");
		expect(news()).toBe(WAITING);
		press(button("Save draft"));
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		expect(news()).toBe("");
		press(now());
		expect(sent(h.waiting("send"))).toEqual({ ...NOW, expectedRev: 3 });
	});

	it("isn't lost to a reading that began before the answer", async () => {
		const h = await shown();
		event(h);
		press(now());
		await reply(h, { kind: "waiting", item: waits() });
		await answered(h, { current: current(2) });
		expect(news()).toBe(WAITING_NOW);
		await answered(h, { current: current(2), items: [waits()] });
		expect(news()).toBe(WAITING_NOW);
	});

	it.each(["APPROVED", "REJECTED"] as const)(
		"isn't believed when a refresh already showed it as %s",
		async (state) => {
			const h = await shown();
			const moved = { current: current(2), items: [proposal(70, state, { rev: 2 })] };
			press(now());
			event(h);
			await answered(h, moved);
			await reply(h, { kind: "waiting", item: waits() });
			expect(news()).not.toContain("waits for your approval");
			await answered(h, moved);
			expect(news()).toBe(state === "APPROVED" ? "" : REJECTED);
			expect(ready(h).waiting).toBeNull();
			expect(off(now())).toBe(state === "APPROVED");
			expect(h.openCalls()).toEqual([]);
		},
	);

	it("needs no second look when a refresh already showed it", async () => {
		const h = await shown();
		press(now());
		event(h);
		await answered(h, { current: current(2), items: [waits()] });
		await reply(h, { kind: "waiting", item: waits() });
		expect(news()).toBe(WAITING_NOW);
		expect(h.openCalls()).toEqual([]);
	});

	it("is believed when the second look fails, but not after closing", async () => {
		for (const closing of [false, true]) {
			const h = await shown();
			press(now());
			event(h);
			await answered(h, { current: current(2) });
			await reply(h, { kind: "waiting", item: waits() });
			expect(news()).toBe("Asking the hub.");
			if (closing) await h.requests.close();
			await act(() => h.waiting("list").fail());
			expect(ready(h).waiting?.id).toBe(closing ? undefined : waits().id);
			if (!closing) expect(news()).toBe(WAITING_UNREAD);
			cleanup();
		}
	});
});

describe("a send that is over", () => {
	const because = (reason: string): string => `Revision 2 wasn't sent, because ${reason}.`;
	const again = " To send it, ask again and approve it again.";
	const voided = (stateReason: string) => ({ stateReason });
	const ends = [
		["REJECTED", {}, REJECTED],
		["EXPIRED", {}, because("it wasn't approved in time")],
		["CANCELLED", {}, because("the send was cancelled")],
		["FAILED", {}, because("sending it failed")],
		["SUPERSEDED", {}, "Another request took the place of the one for revision 2."],
		["SENT", {}, "Revision 2 was sent."],
		[
			"NEEDS_REAPPROVAL",
			voided("missed"),
			because("its time passed before the hub could send it") + again,
		],
		["NEEDS_REAPPROVAL", voided("new_reply"), because("a new message arrived first") + again],
		["NEEDS_REAPPROVAL", voided("not_found"), UNCONFIRMED],
		[
			"NEEDS_REAPPROVAL",
			voided("restored"),
			`The hub was restored from a backup, so revision 2 needs a new approval. The hub that you used before may have sent it or may still send it. ${TWICE}`,
		],
	] as const;

	it.each(ends)("says once how, for %s %j", async (state, overrides, words) => {
		const h = await shown({ current: current(2), items: [waits()] });
		const over = { current: current(2), items: [proposal(70, state, { rev: 2, ...overrides })] };
		event(h);
		await answered(h, over);
		expect(news()).toBe(words);
		expect(why(now())).toBe(words);
		expect(problem()).toBeUndefined();
		expect(off(now())).toBe(false);
		event(h);
		await answered(h, over);
		expect(news()).toBe(words);
		press(now());
		expect(news()).toBe("Asking the hub.");
		await reply(h, { kind: "refused", reason: "UNAVAILABLE" });
		event(h);
		await answered(h, over);
		expect(news()).toBe("");
		expect(problem()).toMatch(/^The hub couldn't prepare this send/);
	});

	it.each([
		["REJECTED", {}, REJECTED],
		["NEEDS_REAPPROVAL", voided("not_found"), UNCONFIRMED],
	] as const)(
		"is told about the request that took its place, for %s %j",
		async (state, overrides, words) => {
			const h = await shown({ current: current(2), items: [waits()] });
			event(h);
			const items = [
				proposal(71, state, { rev: 2, ...overrides }),
				proposal(70, "SUPERSEDED", { rev: 2 }),
				proposal(60, "CANCELLED", { rev: 2 }),
			];
			await answered(h, { current: current(2), items });
			expect(news()).toBe(words);
			expect(off(now())).toBe(false);
		},
	);

	it("is told about each later one too, which the page never saw waiting", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		let items: OutboxItem[] = [];
		for (const [value, state, overrides, words] of [
			[70, "REJECTED", {}, REJECTED],
			[71, "NEEDS_REAPPROVAL", voided("not_found"), UNCONFIRMED],
			[
				72,
				"REJECTED",
				{},
				`Revision 2 wasn't sent this time, because the request was rejected. ${EARLIER} ${TWICE}`,
			],
		] as const) {
			items = [proposal(value, state, { rev: 2, ...overrides }), ...items];
			event(h);
			await answered(h, { current: current(2), items });
			expect(news()).toBe(words);
		}
	});

	it("is told about the newest one that is over, also of a newer revision", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		const changed = current(3, "Their text", "agent");
		const first = proposal(70, "SUPERSEDED", { rev: 2 });
		event(h);
		// The newer revision came after the list was read, so one that it withdrew still waits there.
		const items = [proposal(71, "PENDING_APPROVAL", { rev: 2 }), first];
		await answered(h, { current: changed, items });
		expect(news()).toBe(because("the reply was changed later"));
		event(h);
		const newest = proposal(72, "NEEDS_REAPPROVAL", { rev: 3, stateReason: "not_found" });
		await answered(h, {
			current: changed,
			items: [newest, proposal(71, "SUPERSEDED", { rev: 2 }), first],
		});
		expect(news()).toBe(UNCONFIRMED.replace("revision 2", "revision 3"));
	});

	it.each([
		["not_found", 2],
		["restored", 1],
	] as const)(
		"never denies an earlier send that may have gone out, for %s of revision %i",
		async (stateReason, rev) => {
			const earlier = proposal(60, "NEEDS_REAPPROVAL", { rev, stateReason });
			// The page has just been loaded, so it has followed none of them.
			const h = await shown({ current: current(2), items: [earlier] });
			expect(news()).toBe(`${EARLIER} ${TWICE}`);
			// Text that is there from the start is only read out with the button that it's about.
			expect(why(now())).toBe(news());
			expect(why(later())).toBe(`No time is chosen yet. ${news()}`);
			press(now());
			expect(news()).toBe("Asking the hub.");
			await reply(h, { kind: "waiting", item: waits() });
			expect(news()).toBe(waiting(AFTER_APPROVAL, UNSURE));
			event(h);
			const over = proposal(70, "REJECTED", { rev: 2 });
			await answered(h, { current: current(2), items: [over, earlier] });
			expect(news()).toBe(
				`Revision 2 wasn't sent this time, because the request was rejected. ${EARLIER} ${TWICE}`,
			);
		},
	);

	it.each(StateReason.options)(
		"says that it wasn't sent only when that is sure, for %s",
		async (stateReason) => {
			const h = await shown({ current: current(2), items: [waits()] });
			event(h);
			const over = proposal(70, "NEEDS_REAPPROVAL", { rev: 2, stateReason });
			await answered(h, { current: current(2), items: [over] });
			const unsure = stateReason === "restored" || stateReason === "not_found";
			expect(news()?.includes("wasn't sent")).toBe(!unsure);
			expect(news()?.includes("may have")).toBe(unsure);
		},
	);

	// The hub ends the draft in the same step that sends it.
	it.each([
		["sent", "SENT", "This reply was sent."],
		["discarded", "SUPERSEDED", "This reply was discarded, so it can't be sent."],
	] as const)("is said when it ends the reply on the screen as %s", async (state, end, words) => {
		const h = await shown({ current: current(2), items: [waits()] });
		body().focus();
		event(h);
		const ended = current(2, undefined, undefined, { state });
		await answered(h, { current: ended, items: [proposal(70, end, { rev: 2 })] });
		expect(news()).toBe(words);
		expect(body().value).toBe("Saved text 2");
		expect(document.activeElement).toBe(body());
		expect(inPanel()).toEqual([]);
	});

	it("isn't hidden by the end of the reply when it may have gone out", async () => {
		const earlier = proposal(60, "NEEDS_REAPPROVAL", { rev: 2, stateReason: "not_found" });
		const h = await shown({ current: current(2), items: [earlier] });
		act(() => void h.controller.discard(DRAFT, 2));
		const ended = current(2, undefined, undefined, { state: "discarded" });
		await act(() => h.waiting("discard").answer({ outcome: "discarded", current: ended }));
		expect(news()).toBe(`This reply was discarded, so it can't be sent. ${EARLIER}`);
	});

	it("allows no other request before the open one is answered", async () => {
		const h = await shown();
		press(now());
		for (const state of ["PENDING_APPROVAL", "REJECTED"] as const) {
			event(h);
			await answered(h, { current: current(2), items: [proposal(70, state, { rev: 2 })] });
		}
		expect(news()).toBe("Asking the hub.");
		expect(off(now())).toBe(true);
		await reply(h, { kind: "waiting", item: waits() });
		await answered(h, { current: current(2), items: [proposal(70, "REJECTED", { rev: 2 })] });
		expect(news()).toBe(REJECTED);
		expect(off(now())).toBe(false);
	});

	it("is followed through its approval", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		for (const state of ["APPROVED", "SENDING"] as const) {
			event(h);
			await answered(h, { current: current(2), items: [proposal(70, state, { rev: 2 })] });
			expect(news()).toBe("");
			expect(off(now())).toBe(true);
		}
		event(h);
		await answered(h, { current: current(2), items: [proposal(70, "FAILED", { rev: 2 })] });
		expect(news()).toBe(because("sending it failed"));
	});

	it("is named when another revision withdrew it, until the next one comes", async () => {
		const h = await shown({ current: current(2), items: [waits()] });
		const items = [proposal(70, "SUPERSEDED", { rev: 2 })];
		event(h);
		await answered(h, { current: current(3, "Their text", "agent"), items });
		expect(news()).toBe(because("the reply was changed later"));
		event(h);
		await answered(h, { current: current(4, "Later text", "agent"), items });
		expect(news()).toBe("");
	});

	it.each([
		["REJECTED", {}, REJECTED, "Nothing has been sent."],
		["NEEDS_REAPPROVAL", voided("not_found"), "it may have gone out", UNSURE],
		["NEEDS_REAPPROVAL", voided("restored"), "may have sent it", UNSURE],
	] as const)(
		"gives way to another one that waits or holds the reply, for %s %j",
		async (end, overrides, ended, before) => {
			const over = proposal(70, end, { rev: 2, ...overrides });
			const h = await shown({ current: current(2), items: [waits()] });
			event(h);
			await answered(h, { current: current(2), items: [over] });
			expect(news()).toContain(ended);
			for (const [state, words] of [
				["PENDING_APPROVAL", waiting(TIME_ELSEWHERE, before)],
				["APPROVED", ""],
			] as const) {
				event(h);
				const items = [proposal(71, state, { rev: 2 }), over];
				await answered(h, { current: current(2), items });
				expect(news()).toBe(words);
			}
		},
	);
});

describe("leaving and closing", () => {
	it("leaves the draft alone after closing", async () => {
		const h = harness();
		const leave = vi.fn();
		const client = { requestDraftSend: vi.fn() };
		const requests = createSendRequests(client, { ...h.controller, subscribe: () => leave });
		expect(leave).not.toHaveBeenCalled();
		await requests.close();
		expect(leave).toHaveBeenCalledExactlyOnceWith();
	});

	it("never shows the answer for one draft at another", async () => {
		const h = harness();
		const { rerender } = render(pane(h));
		await answered(h, { current: current(2) });
		press(now());
		rerender(pane(h, { conversationId: OTHER_CONVERSATION }));
		const other = { id: OTHER_DRAFT, conversationId: OTHER_CONVERSATION };
		await answered(h, { current: current(2, "Other draft", "owner", other) });
		await reply(h, { kind: "refused", reason: "DRAFT_LOCKED" });
		expect(problem()).toBeUndefined();
		expect(news()).toBe("");
		expect(off(now())).toBe(false);
		expect(h.openCalls()).toEqual([]);
		press(now());
		expect(h.waiting("send").args).toEqual([OTHER_DRAFT, NOW]);
	});

	it("waits for the open request, aborts it and starts nothing afterwards", async () => {
		const h = await shown();
		press(now());
		const request = h.waiting("send");
		const closed = vi.fn();
		const closing = h.requests.close();
		void closing.then(closed);
		expect(h.requests.close()).toBe(closing);
		expect(request.signal.aborted).toBe(true);
		await settled();
		expect(closed).not.toHaveBeenCalled();
		await act(() => request.answer({ kind: "waiting", item: waits() }));
		await closing;
		expect(ready(h).waiting).toBeNull();
		await h.requests.ask(DRAFT, NOW as DraftSendRequest);
		await h.requests.tryAgain(DRAFT);
		expect(sends(h)).toHaveLength(1);
	});
});
