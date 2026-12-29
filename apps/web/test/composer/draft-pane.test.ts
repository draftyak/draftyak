import { ApiClientError } from "@draftyak/client";
import { Account } from "@draftyak/protocol/entities/account";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import type { OutboxState } from "@draftyak/protocol/entities/outbox";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, Fragment, type ReactElement, StrictMode, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DraftPane, type DraftPaneProps } from "../../src/composer/DraftPane.tsx";
import {
	InboxWorkspace,
	type InboxWorkspaceComposer,
	type InboxWorkspaceProps,
} from "../../src/inbox/InboxWorkspace.tsx";
import {
	ACCOUNT,
	answerReading,
	CONVERSATION,
	closeHarnesses,
	content,
	current,
	draft,
	type Harness,
	type HubState,
	harness,
	id,
	OTHER_CONVERSATION,
	OTHER_DRAFT,
	OWNER,
	proposal,
	ready,
	revision,
	sent,
} from "./draft-fixtures.ts";

const OTHER_ACCOUNT = id(21);
const HOSTILE = '<img src=x onerror="alert(1)"><a href="https://evil.example">click</a>';

function account(value: string, alias: string): Account {
	return Account.parse({
		channel: "email",
		id: value,
		userId: OWNER,
		alias,
		address: `${alias}@example.invalid`,
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(99),
	});
}
const ACCOUNTS = [account(ACCOUNT, "first-mail"), account(OTHER_ACCOUNT, "second-mail")];

function conversation(value: string): Conversation {
	return Conversation.parse({
		channel: "email",
		id: value,
		accountId: ACCOUNT,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: true,
		lastMessageAt: 0,
		threadId: `thread-${value}`,
		subject: { untrusted: true, text: "Subject" },
		labelIds: [],
	});
}

function workspace(
	accountId: string,
	conversationId: string | null,
): Omit<InboxWorkspaceProps, "composer"> {
	const items = accountId === ACCOUNT ? [CONVERSATION, OTHER_CONVERSATION].map(conversation) : [];
	return {
		accounts: { status: "ready", items: ACCOUNTS },
		selectedAccountId: accountId,
		onSelectAccount() {},
		conversationList: {
			accountId,
			data: { status: "ready", items },
			selectedConversationId: conversationId,
			intents: { selectConversation() {}, retry() {} },
		},
		conversationView: {
			accountId,
			conversationId,
			conversation: items.find((row) => row.id === conversationId) ?? null,
			messages: { status: "ready", items: [] },
			selectedMessageId: null,
			bodyPresentation: null,
			intents: { back() {}, selectMessage() {}, retry() {} },
		},
	};
}

interface InboxProps extends Pick<DraftPaneProps, "controller" | "sourceBody"> {
	readonly accountsLoading?: boolean;
	readonly onSlot?: (slot: InboxWorkspaceComposer) => void;
}

/** The inbox as an application joins it: every way out of a draft asks the controller first. */
function Inbox({ controller, sourceBody, accountsLoading, onSlot }: InboxProps): ReactElement {
	const [selected, select] = useState<{ account: string; conversation: string | null }>({
		account: ACCOUNT,
		conversation: CONVERSATION,
	});
	const go = async (next: typeof selected): Promise<void> => {
		if (await controller.confirmLeave()) select(next);
	};
	const { accounts, ...rest } = workspace(selected.account, selected.conversation);
	return createElement(DraftPane, {
		controller,
		accountId: selected.account,
		conversationId: selected.conversation,
		sourceBody,
		renderInbox: (composer) => {
			onSlot?.(composer);
			return createElement(
				Fragment,
				null,
				createElement(
					"button",
					{
						type: "button",
						onClick: () => void go({ account: ACCOUNT, conversation: OTHER_CONVERSATION }),
					},
					"Next conversation",
				),
				createElement(InboxWorkspace, {
					...rest,
					accounts: accountsLoading ? { status: "loading" } : accounts,
					onSelectAccount: (value) => void go({ account: value, conversation: null }),
					composer,
				}),
			);
		},
	});
}

const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole("button", { name });
const press = (name: string | RegExp): void => {
	const target = button(name);
	target.focus();
	fireEvent.click(target);
};
const field = (): HTMLTextAreaElement => screen.getByRole("textbox", { name: "Draft body" });
const write = (value: string): void => {
	field().focus();
	fireEvent.change(field(), { target: { value } });
};
const notice = (): HTMLElement => {
	const element = document.querySelector<HTMLElement>(".draft-notice");
	if (element === null) throw new Error("Expected the notice below the text");
	return element;
};
const news = (): string | null => within(notice()).getByRole("status").textContent;
const problems = (): (string | null)[] =>
	within(notice())
		.queryAllByRole("alert")
		.map((element) => element.textContent);
const question = (): HTMLElement | null => screen.queryByRole("dialog");

const answered = (h: Harness, state: HubState): Promise<void> => act(() => answerReading(h, state));
const event = (h: Harness): void =>
	act(() => {
		void h.controller.refetch(new AbortController().signal).catch(() => {});
	});

async function shown(
	state: HubState = { current: current(2) },
	props: Partial<InboxProps> = {},
): Promise<Harness> {
	const h = harness();
	render(createElement(Inbox, { controller: h.controller, ...props }));
	await answered(h, state);
	return h;
}

// jsdom has no modal dialogs. This is the part of a browser's behavior that the pane relies on.
const native = Object.getOwnPropertyDescriptors(HTMLDialogElement.prototype);
/** How a closed dialog tells the page so. A browser does that a little later. */
let tellClosed: (tell: () => void) => void = queueMicrotask;
beforeAll(() => {
	const before = new WeakMap<HTMLDialogElement, Element | null>();
	Object.defineProperties(HTMLDialogElement.prototype, {
		showModal: {
			configurable: true,
			value(this: HTMLDialogElement) {
				before.set(this, document.activeElement);
				this.open = true;
				this.querySelector("button")?.focus();
			},
		},
		close: {
			configurable: true,
			value(this: HTMLDialogElement) {
				this.open = false;
				(before.get(this) as HTMLElement | null | undefined)?.focus();
				tellClosed(() => this.dispatchEvent(new Event("close")));
			},
		},
	});
});
afterAll(() => {
	for (const name of ["showModal", "close"] as const) {
		Reflect.deleteProperty(HTMLDialogElement.prototype, name);
		if (native[name] !== undefined)
			Object.defineProperty(HTMLDialogElement.prototype, name, native[name]);
	}
});
afterEach(async () => {
	tellClosed = queueMicrotask;
	cleanup();
	await closeHarnesses();
});

describe("the reply slot", () => {
	it("shows loading, an error with a retry, and the draft", async () => {
		const h = harness();
		render(createElement(Inbox, { controller: h.controller, sourceBody: "The message body" }));
		const pane = screen.getByRole("region", { name: "Reply draft" });
		expect(within(pane).getByRole("status").textContent).toBe("Loading reply draft");
		await act(() => h.waiting("list").fail());
		expect(within(pane).getByRole("alert").textContent).toBe("Reply draft unavailable");
		press("Retry reply draft");
		expect(within(pane).getByRole("status").textContent).toBe("Loading reply draft");
		await answered(h, { current: current(2) });
		expect(field().value).toBe("Saved text 2");
		expect(within(pane).getByText("The message body")).toBeDefined();
		expect(button("Save draft").disabled).toBe(true);
		expect(news()).toBe("");
		expect(problems()).toEqual([]);
		expect(document.body.textContent).not.toMatch(/DYTEST|outbox item|requests? a new revision/i);
	});

	it("says that there is no draft, and asks for none without a conversation", async () => {
		const h = await shown({ current: null });
		expect(screen.getByText("No reply draft")).toBeDefined();
		await act(async () => press(/second-mail/));
		expect(screen.queryByRole("region", { name: "Reply draft" })).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(h.names()).toEqual(["list"]);
	});

	it("loads once in strict mode", () => {
		const h = harness();
		render(createElement(StrictMode, null, createElement(Inbox, { controller: h.controller })));
		expect(h.names()).toEqual(["list"]);
	});

	it("never offers one conversation's draft for another", async () => {
		const slots: InboxWorkspaceComposer[] = [];
		const h = await shown(undefined, { onSlot: (slot) => slots.push(slot) });
		slots.length = 0;
		await act(async () => press("Next conversation"));
		expect(slots.map(({ conversationId, status }) => [conversationId, status])).toEqual(
			slots.map(() => [OTHER_CONVERSATION, "loading"]),
		);
		expect(slots.length).toBeGreaterThan(0);
		expect(screen.queryByRole("alert")).toBeNull();
		await answered(h, { current: null });
		expect(screen.getByText("No reply draft")).toBeDefined();
	});

	it("shows hostile text as text", async () => {
		const h = await shown({ current: current(2, HOSTILE, "agent") }, { sourceBody: HOSTILE });
		write("My text");
		event(h);
		await answered(h, { current: current(3, `${HOSTILE} again`, "plugin") });
		expect(within(notice()).getByText(`${HOSTILE} again`)).toBeDefined();
		expect(document.querySelector("img,a,script,iframe,object")).toBeNull();
	});

	it("draws the inbox again for the first key only", async () => {
		const onSlot = vi.fn();
		await shown(undefined, { onSlot });
		write("M");
		expect(within(notice()).getByText("Your text isn't saved yet.")).toBeDefined();
		onSlot.mockClear();
		write("My text");
		expect(field().value).toBe("My text");
		expect(onSlot).not.toHaveBeenCalled();
	});

	it("keeps the text while the inbox takes the draft off the screen", async () => {
		const h = harness();
		const view = (accountsLoading: boolean) =>
			createElement(Inbox, { controller: h.controller, accountsLoading });
		const { rerender } = render(view(false));
		await answered(h, { current: current(2) });
		write("My text");
		rerender(view(true));
		expect(screen.queryByRole("textbox", { name: "Draft body" })).toBeNull();
		expect(ready(h).left).toMatchObject([{ body: "My text" }]);
		rerender(view(false));
		expect(field().value).toBe("My text");
		expect(ready(h).left).toEqual([]);
		expect(button("Save draft").disabled).toBe(false);
	});
});

describe("saving from the pane", () => {
	it("saves once and shows the new revision with its author", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		expect(news()).toBe("Saving your text.");
		expect(button("Save draft").disabled).toBe(true);
		expect(document.activeElement).toBe(field());
		const form = field().closest("form");
		if (form === null) throw new Error("Expected the form of the draft");
		fireEvent.submit(form);
		expect(h.names().filter((name) => name === "save")).toHaveLength(1);
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 2, content: content("My text") });
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		expect(news()).toBe("Saved as revision 3 (Owner).");
		expect(field().value).toBe("My text");
		expect(document.activeElement).toBe(field());
		expect(screen.getByRole("region", { name: "Revision 3 body" }).textContent).toBe("My text");
		const newest = within(screen.getByRole("region", { name: "Revision history" })).getAllByRole(
			"listitem",
		)[0];
		expect(newest?.textContent).toMatch(/^Revision 3 Owner/);
	});

	it("lets the owner write on while the text is being saved", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		expect(field().readOnly).toBe(false);
		write("My text and more");
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		expect(news()).toBe("Saved as revision 3 (Owner). What you wrote since isn't saved yet.");
		expect(field().value).toBe("My text and more");
		expect(button("Save draft").disabled).toBe(false);
	});

	async function conflict(): Promise<Harness> {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(() =>
			h.waiting("save").answer({ outcome: "conflict", current: current(3, "Their text", "agent") }),
		);
		expect(news()).toBe(
			"Your text wasn't saved, because revision 3 (Agent) came first. It's kept here.",
		);
		expect(field().value).toBe("My text");
		expect(button("Save draft").disabled).toBe(true);
		const newer = within(notice()).getByText("Show revision 3").closest("details");
		expect(newer?.querySelector("pre")?.textContent).toBe("Their text");
		return h;
	}

	it("offers both texts after a conflict and saves the owner's on top", async () => {
		const h = await conflict();
		press("Save my text on top of revision 3");
		expect(document.activeElement).toBe(field());
		expect(news()).toBe("Saving your text.");
		expect(within(notice()).queryByText(/revision 3/)).toBeNull();
		expect(sent(h.waiting("save"))).toEqual({ expectedRev: 3, content: content("My text") });
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(4, "My text") }));
		expect(news()).toBe("Saved as revision 4 (Owner).");
	});

	it("says when the hub refused the owner's choice, and offers the next one", async () => {
		const h = await conflict();
		press("Save my text on top of revision 3");
		await act(() => h.waiting("save").fail(new ApiClientError("INVALID_REQUEST")));
		await answered(h, { current: current(3, "Their text", "agent") });
		const refused = ["The hub refused to save your text. It's kept here, but it isn't saved."];
		expect(problems()).toEqual(refused);
		expect(button("Save draft").disabled).toBe(false);
		event(h);
		await answered(h, { current: current(4, "Newest text", "agent") });
		expect(problems()).toEqual([]);
		expect(news()).toBe(
			"Revision 4 (Agent) was saved while you were writing. Your text is kept here.",
		);
		expect(button("Save my text on top of revision 4")).toBeDefined();
		expect(field().value).toBe("My text");
	});

	it("doesn't claim to know what became of a save that a newer revision may hide", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(() => h.waiting("save").fail(new ApiClientError("CLIENT_UNAVAILABLE")));
		await answered(h, { current: current(4, "Their text", "agent") });
		expect(news()).toBe(
			"Revision 4 (Agent) is the newest one now, and it isn't your text. Yours is kept here.",
		);
		expect(button("Save my text on top of revision 4")).toBeDefined();
		expect(field().value).toBe("My text");
	});

	it("takes the newer text after a conflict when the owner wants that", async () => {
		const h = await conflict();
		press("Drop my text and use revision 3");
		expect(document.activeElement).toBe(field());
		expect(field().value).toBe("Their text");
		expect(news()).toBe("");
		expect(h.openCalls()).toEqual([]);
	});

	it("explains an approved send that holds the draft and keeps the text", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(() => h.waiting("save").answer({ outcome: "locked", current: current(2) }));
		await answered(h, { current: current(2), items: [proposal(60, "SCHEDULED")] });
		expect(news()).toBe(
			"An approved send holds this draft, so it can't be changed now. Your text isn't saved, but it's kept here.",
		);
		expect(field().value).toBe("My text");
		expect(field().readOnly).toBe(true);
		expect(button("Save draft").disabled).toBe(true);
		event(h);
		await answered(h, { current: current(2), items: [proposal(60, "CANCELLED")] });
		expect(problems()).toEqual([
			"Your text wasn't saved. It's kept here, so you can save it again.",
		]);
		expect(button("Save draft").disabled).toBe(false);
	});

	it("keeps the text of a draft that was sent meanwhile", async () => {
		const h = await shown();
		write("My text");
		event(h);
		await answered(h, { current: current(2, undefined, undefined, { state: "sent" }) });
		expect(problems()).toEqual(["Your text wasn't saved. Copy it if you still need it."]);
		expect(field().value).toBe("My text");
		expect(field().readOnly).toBe(true);
	});

	it("says when the hub refused the text", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(() => h.waiting("save").fail(new ApiClientError("FORBIDDEN")));
		await answered(h, { current: current(2) });
		expect(problems()).toEqual([
			"The hub refused to save your text. It's kept here, but it isn't saved.",
		]);
		expect(field().value).toBe("My text");
	});

	it("allows no second save until it knows what became of the first", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(() => h.waiting("save").fail(new ApiClientError("CLIENT_UNAVAILABLE")));
		expect(news()).toBe("The hub didn't answer. Checking whether your text was saved.");
		expect(button("Save draft").disabled).toBe(true);
		await act(() => h.waiting("list").fail());
		expect(problems()).toEqual([
			"The hub can't be reached, so it isn't clear whether your text was saved. It's kept here.",
		]);
		expect(button("Save draft").disabled).toBe(true);
		expect(field().value).toBe("My text");
		press("Check again");
		expect(document.activeElement).toBe(field());
		await answered(h, { current: current(3, "My text") });
		expect(news()).toBe("Saved as revision 3 (Owner).");
		expect(problems()).toEqual([]);
		expect(h.names().filter((name) => name === "save")).toHaveLength(1);
	});
});

describe("events and history in the pane", () => {
	it("leaves the unsaved text alone and offers the newer revision", async () => {
		const h = await shown();
		write("My text");
		event(h);
		await answered(h, { current: current(3, "Their text", "ai") });
		expect(news()).toBe(
			"Revision 3 (Automation) was saved while you were writing. Your text is kept here.",
		);
		expect(field().value).toBe("My text");
		expect(field().readOnly).toBe(false);
		expect(document.activeElement).toBe(field());
		write("My longer text");
		press("Save my text on top of revision 3");
		expect(sent(h.waiting("save"))).toEqual({
			expectedRev: 3,
			content: content("My longer text"),
		});
	});

	it("keeps the draft when a refresh fails, with a retry", async () => {
		const h = await shown();
		event(h);
		await act(() => h.waiting("list").fail());
		expect(problems()).toEqual(["The draft couldn't be refreshed. This is what was loaded last."]);
		expect(field().value).toBe("Saved text 2");
		press("Refresh the draft again");
		expect(document.activeElement).toBe(field());
		await answered(h, { current: current(3) });
		expect(problems()).toEqual([]);
		expect(field().value).toBe("Saved text 3");
	});

	it("says once that refreshing fails, and keeps the focus on its button", async () => {
		const h = await shown();
		event(h);
		await act(() => h.waiting("list").fail());
		const alert = within(notice()).getByRole("alert");
		const again = button("Refresh the draft again");
		again.focus();
		event(h);
		expect(again.textContent).toBe("Refreshing the draft");
		expect(again.getAttribute("aria-disabled")).toBe("true");
		await act(() => h.waiting("list").fail());
		expect(again.textContent).toBe("Refresh the draft again");
		expect(within(notice()).getByRole("alert")).toBe(alert);
		expect(document.activeElement).toBe(again);
	});

	it("loads older revisions on request and keeps the focus there", async () => {
		const h = await shown({ current: current(3) });
		const history = within(screen.getByRole("region", { name: "Revision history" }));
		expect(history.getAllByRole("listitem")).toHaveLength(1);
		press("Show older revisions");
		expect(button("Loading older revisions").getAttribute("aria-disabled")).toBe("true");
		press("Loading older revisions");
		expect(h.names().filter((name) => name === "history")).toHaveLength(1);
		await act(() => h.waiting("history").fail());
		expect(screen.getByRole("alert").textContent).toBe("Older revisions couldn't be loaded.");
		expect(document.activeElement).toBe(button("Show older revisions"));
		press("Show older revisions");
		await act(() =>
			h.waiting("history").answer({
				draftId: draft(3).id,
				revisions: [revision(1), revision(2), revision(3)],
				nextAfterRev: null,
			}),
		);
		expect(history.getAllByRole("listitem")).toHaveLength(3);
		expect(document.activeElement?.textContent).toBe("All revisions are listed.");
	});

	it("offers another open draft, and asks before unsaved text is left for it", async () => {
		const h = await shown();
		event(h);
		const newer = draft(1, { id: OTHER_DRAFT, createdAt: 300 });
		await answered(h, { current: current(2), drafts: [newer, draft(2)] });
		expect(screen.getByText("This conversation has another open draft.")).toBeDefined();
		write("My text");
		await act(async () => press("Open the other draft"));
		expect(question()).not.toBeNull();
		await act(async () => press("Leave and drop my text"));
		await answered(h, {
			current: current(1, "Newer draft", "agent", { id: OTHER_DRAFT, createdAt: 300 }),
			drafts: [newer, draft(2)],
		});
		expect(field().value).toBe("Newer draft");
		expect(document.activeElement).toBe(field());
		expect(screen.queryByText("This conversation has another open draft.")).toBeNull();
	});
});

describe("discarding from the pane", () => {
	const KEPT = "A discarded draft can't be changed, sent or brought back.";
	const WAITS =
		"A request to send this draft waits for your approval, so it can't be discarded now. To withdraw the request, change the text and save it. Then you can discard the draft.";
	const HOLDS = "An approved send holds this draft, so it can't be discarded now.";
	const ended = (state: "sent" | "discarded") => current(2, undefined, undefined, { state });
	const waits = (state: OutboxState = "PENDING_APPROVAL") => proposal(70, state, { rev: 2 });

	const part = (): HTMLElement => screen.getByRole("region", { name: "Discard this draft" });
	const told = (): string | null => within(part()).getByRole("status").textContent;
	const alarm = (): string | null | undefined => within(part()).queryByRole("alert")?.textContent;
	const opener = (): HTMLButtonElement => button("Discard draft");
	const off = (): boolean => opener().getAttribute("aria-disabled") === "true";
	const described = (element: HTMLElement | null): string | null | undefined =>
		document.getElementById(element?.getAttribute("aria-describedby") ?? "")?.textContent;
	const asks = (h: Harness): number => h.names().filter((name) => name === "discard").length;
	const reply = (h: Harness, value: unknown): Promise<void> =>
		act(() => h.waiting("discard").answer(value));
	const confirm = async (): Promise<void> => {
		press("Discard draft");
		await act(async () => press("Discard the draft"));
	};

	it.each([
		["the button that keeps it", async () => press("Keep the draft")],
		["Escape", async () => (question() as HTMLDialogElement).close()],
	])("asks first, and %s changes nothing", async (_name, keep) => {
		const h = await shown();
		press("Discard draft");
		expect(screen.getByRole("dialog", { name: "Discard this draft?" })).toBe(question());
		expect(described(question())).toBe(KEPT);
		expect(document.activeElement).toBe(button("Keep the draft"));
		await act(keep);
		expect(question()).toBeNull();
		expect(document.activeElement).toBe(opener());
		expect(told()).toBe("");
		press("Discard draft");
		expect(question()).not.toBeNull();
		expect(asks(h)).toBe(0);
	});

	it("says that unsaved text goes too, asks the hub once and leaves the focus there", async () => {
		const h = await shown();
		write("My text");
		press("Discard draft");
		expect(described(question())).toBe(`${KEPT} The text that you haven't saved is lost as well.`);
		await act(async () => press("Discard the draft"));
		expect(question()).toBeNull();
		expect(told()).toBe("Discarding the draft.");
		expect(document.activeElement).toBe(opener());
		expect([off(), button("Save draft").disabled]).toEqual([true, true]);
		press("Discard draft");
		expect(question()).toBeNull();
		expect(h.waiting("discard").args).toEqual([draft(2).id, { expectedRev: 2 }]);
		await reply(h, { outcome: "discarded", current: ended("discarded") });
		expect(told()).toBe("The draft was discarded.");
		expect(document.activeElement).toBe(part());
		expect(within(part()).queryByRole("button")).toBeNull();
		expect(field()).toMatchObject({ value: "Saved text 2", readOnly: true });
		expect(problems()).toEqual([]);
		expect(ready(h).unsaved).toBe(false);
		expect(asks(h)).toBe(1);
	});

	it("isn't confirmed by the second click of a double click", async () => {
		const h = await shown();
		press("Discard draft");
		fireEvent.click(button("Discard the draft"), { detail: 2 });
		expect(question()).not.toBeNull();
		expect(asks(h)).toBe(0);
		await act(async () => void fireEvent.click(button("Discard the draft"), { detail: 1 }));
		expect(asks(h)).toBe(1);
	});

	it("neither opens nor answers its question by a key held down", async () => {
		await shown();
		const held = (name: string) => fireEvent.keyDown(button(name), { key: "Enter", repeat: true });
		expect(held("Discard draft")).toBe(false);
		press("Discard draft");
		expect(held("Keep the draft")).toBe(false);
		expect(held("Discard the draft")).toBe(false);
		expect(fireEvent.keyDown(button("Keep the draft"), { key: "Enter" })).toBe(true);
	});

	it.each([
		[
			"a newer revision",
			{ outcome: "conflict", current: current(3, "Their text", "agent") },
			"The draft wasn't discarded, because revision 3 (Agent) came first. Look at it before you discard it.",
			null,
		],
		[
			"a request that waits",
			{ outcome: "locked", reason: "PENDING_APPROVAL", current: current(2) },
			WAITS,
			"PENDING_APPROVAL",
		],
		[
			"an approved send",
			{ outcome: "locked", reason: "APPROVED", current: current(2) },
			HOLDS,
			"SCHEDULED",
		],
	] as const)(
		"tells of %s and leaves the focus on the button",
		async (_name, answer, words, held) => {
			const h = await shown();
			write("My text");
			await confirm();
			await reply(h, answer);
			expect([told(), alarm()]).toEqual([words, undefined]);
			if (held !== null) await answered(h, { current: current(2), items: [waits(held)] });
			expect(part().textContent).toContain(words);
			expect(described(opener())).toBe(words);
			expect(off()).toBe(held !== null);
			expect(document.activeElement).toBe(opener());
			expect(field().value).toBe("My text");
		},
	);

	it("tells that the draft was sent first, and keeps the unsaved text", async () => {
		const h = await shown();
		write("My text");
		await confirm();
		await reply(h, { outcome: "conflict", current: ended("sent") });
		expect(told()).toBe("The draft wasn't discarded, because it was sent first.");
		expect(document.activeElement).toBe(part());
		expect(problems()).toEqual(["Your text wasn't saved. Copy it if you still need it."]);
		expect(field().value).toBe("My text");
	});

	it("says when the hub refused, and can be asked again", async () => {
		const h = await shown();
		await confirm();
		await act(() => h.waiting("discard").fail(new ApiClientError("FORBIDDEN")));
		await answered(h, { current: current(2) });
		expect(told()).toBe("");
		expect(alarm()).toBe("The hub refused to discard the draft, so nothing was changed.");
		expect(off()).toBe(false);
		await confirm();
		expect(alarm()).toBeUndefined();
		expect(asks(h)).toBe(2);
	});

	it("finds out what became of a request without an answer", async () => {
		const h = await shown();
		await confirm();
		await act(() => h.waiting("discard").fail(new ApiClientError("CLIENT_UNAVAILABLE")));
		expect(told()).toBe("The hub didn't answer. Checking whether the draft was discarded.");
		expect(off()).toBe(true);
		await act(() => h.waiting("list").fail());
		expect(told()).toBe("");
		expect(alarm()).toBe(
			"The hub can't be reached, so it isn't clear whether the draft was discarded.",
		);
		expect(problems()).toEqual([]);
		press("Check again");
		expect(document.activeElement).toBe(part());
		await answered(h, { current: current(2) });
		expect(alarm()).toBe("The draft wasn't discarded. You can try again.");
		await confirm();
		await act(() => h.waiting("discard").fail());
		await answered(h, { current: ended("discarded") });
		expect(told()).toBe("The draft was discarded.");
		expect(alarm()).toBeUndefined();
		expect(document.activeElement).toBe(part());
		expect(asks(h)).toBe(2);
	});

	it("discards no revision that came while the question was open", async () => {
		const h = await shown();
		press("Discard draft");
		event(h);
		await answered(h, { current: current(3, "Their text", "agent") });
		expect(question()).not.toBeNull();
		await act(async () => press("Discard the draft"));
		expect(asks(h)).toBe(0);
		expect(told()).toMatch(
			/^The draft wasn't discarded, because revision 3 \(Agent\) came first\./,
		);
		await confirm();
		expect(h.waiting("discard").args[1]).toEqual({ expectedRev: 3 });
	});

	it("takes the question back when a send holds the draft meanwhile", async () => {
		const h = await shown();
		press("Discard draft");
		event(h);
		await answered(h, { current: current(2), items: [waits("APPROVED")] });
		expect(question()).toBeNull();
		expect(document.activeElement).toBe(opener());
		expect([told(), described(opener())]).toEqual(["", HOLDS]);
		event(h);
		await answered(h, { current: current(2), items: [waits("CANCELLED")] });
		expect(question()).toBeNull();
		expect([off(), described(opener())]).toEqual([false, ""]);
	});

	it("asks anew when another draft takes the place of this one", async () => {
		const h = await shown();
		press("Discard draft");
		event(h);
		await answered(h, { current: current(2, undefined, undefined, { id: OTHER_DRAFT }) });
		expect(question()).toBeNull();
		await confirm();
		expect(h.waiting("discard").args).toEqual([OTHER_DRAFT, { expectedRev: 2 }]);
	});

	it.each([
		["during the question", () => press("Discard draft"), () => field()],
		["with the focus on the button", () => opener().focus(), () => field()],
		[
			"with the focus elsewhere",
			() => button("Next conversation").focus(),
			() => button("Next conversation"),
		],
	])("hands the focus on when the draft ends %s", async (_name, before, focused) => {
		const h = await shown();
		before();
		event(h);
		await answered(h, { current: ended("sent") });
		expect(question()).toBeNull();
		expect(document.activeElement).toBe(focused());
		expect(told()).toBe("");
	});

	it("gives the keyboard to a button that the mouse didn't focus", async () => {
		await shown();
		// Safari focuses no button for a click.
		fireEvent.click(opener());
		await act(async () => press("Keep the draft"));
		expect(document.activeElement).toBe(opener());
	});

	it("isn't offered while the text is being saved or a request waits", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		press("Discard draft");
		expect(question()).toBeNull();
		expect(described(opener())).toBe(
			"Wait until it's clear whether your text was saved. Then you can discard the draft.",
		);
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		expect(off()).toBe(false);
		event(h);
		const items = [proposal(70, "PENDING_APPROVAL", { rev: 3 })];
		await answered(h, { current: current(3, "My text"), items });
		press("Discard draft");
		expect(question()).toBeNull();
		expect([told(), described(opener())]).toEqual(["", WAITS]);
	});

	it("offers no choice between two texts while the draft is being discarded", async () => {
		const h = await shown();
		write("My text");
		event(h);
		await answered(h, { current: current(3, "Their text", "agent") });
		const choice = () => screen.queryByRole("button", { name: "Drop my text and use revision 3" });
		expect(choice()).not.toBeNull();
		await confirm();
		expect(choice()).toBeNull();
		await act(() => h.waiting("discard").fail(new ApiClientError("FORBIDDEN")));
		expect(choice()).not.toBeNull();
	});
});

describe("leaving unsaved text", () => {
	it.each([
		["another account", /second-mail/],
		["another conversation", "Next conversation"],
	] as const)("asks before %s opens, and staying keeps everything", async (_name, way) => {
		const h = await shown();
		write("My text");
		await act(async () => press(way));
		const asked = screen.getByRole("dialog", { name: "Leave this reply?" });
		const reason = asked.ownerDocument.getElementById(asked.getAttribute("aria-describedby") ?? "");
		expect(reason?.textContent).toBe("Your text isn't saved. If you leave now, it's lost.");
		expect(document.activeElement).toBe(button("Stay and keep my text"));
		await act(async () => press("Stay and keep my text"));
		expect(question()).toBeNull();
		expect(document.activeElement).toBe(button(way));
		expect(field().value).toBe("My text");
		expect(button(/first-mail/).getAttribute("aria-current")).toBe("true");
		expect(ready(h).changed).toBe(true);
		expect(h.openCalls()).toEqual([]);
	});

	it("leaves after the owner says so, and drops the text of that draft", async () => {
		const h = await shown();
		write("My text");
		await act(async () => press("Next conversation"));
		await act(async () => press("Leave and drop my text"));
		expect(question()).toBeNull();
		await answered(h, {
			current: current(1, "Other draft", "ai", {
				id: OTHER_DRAFT,
				conversationId: OTHER_CONVERSATION,
			}),
		});
		expect(field().value).toBe("Other draft");
		expect(document.activeElement).toBe(button("Next conversation"));
		expect(h.controller.getSnapshot().unsaved).toBe(false);
	});

	it("takes Escape for staying", async () => {
		const h = await shown();
		write("My text");
		await act(async () => press("Next conversation"));
		const asked = question();
		if (!(asked instanceof HTMLDialogElement)) throw new Error("Expected a native dialog");
		await act(async () => asked.close());
		expect(question()).toBeNull();
		expect(h.controller.getSnapshot().asking).toBe(false);
		expect(field().value).toBe("My text");
		await act(async () => press("Next conversation"));
		expect(question()).not.toBeNull();
	});

	it("asks again for a press before the page hears that Escape closed the question", async () => {
		const h = await shown();
		write("My text");
		await act(async () => press("Next conversation"));
		const asked = question();
		if (!(asked instanceof HTMLDialogElement)) throw new Error("Expected a native dialog");
		const tells: (() => void)[] = [];
		tellClosed = (tell) => void tells.push(tell);
		await act(async () => asked.dispatchEvent(new Event("cancel", { cancelable: true })));
		// The browser closes it after that event, unless the page already has.
		if (asked.open) act(() => asked.close());
		expect(question()).toBeNull();
		expect(document.activeElement).toBe(button("Next conversation"));
		await act(async () => press(/second-mail/));
		await act(async () => {
			for (const tell of tells) tell();
		});
		expect(document.activeElement).toBe(button("Stay and keep my text"));
		await act(async () => press("Leave and drop my text"));
		expect(button(/second-mail/).getAttribute("aria-current")).toBe("true");
		expect(h.controller.getSnapshot().unsaved).toBe(false);
	});

	it("goes on by itself when a running save ends well", async () => {
		const h = await shown();
		write("My text");
		press("Save draft");
		await act(async () => press("Next conversation"));
		expect(question()?.textContent).toContain("Your text is still being saved.");
		await act(() => h.waiting("save").answer({ outcome: "saved", current: current(3, "My text") }));
		expect(question()).toBeNull();
		expect(h.waiting("list").args).toEqual([OTHER_CONVERSATION]);
	});

	it("answers an open question with staying when it leaves the screen", async () => {
		const h = harness();
		const { unmount } = render(createElement(Inbox, { controller: h.controller }));
		await answered(h, { current: current(2) });
		write("My text");
		const leaving = h.controller.confirmLeave();
		unmount();
		await expect(leaving).resolves.toBe(false);
		expect(h.controller.getSnapshot().unsaved).toBe(true);
	});
});
