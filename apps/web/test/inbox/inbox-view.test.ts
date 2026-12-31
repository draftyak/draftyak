import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { ApiClientError, type ApiMailSearchHit, type ApiMailSearchPage } from "@draftyak/client";
import { Account } from "@draftyak/protocol/entities/account";
import { Conversation } from "@draftyak/protocol/entities/conversation";
import { Message } from "@draftyak/protocol/entities/message";
import type { ConversationPage, MessageBody, MessagePage } from "@draftyak/protocol/inbox-api";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement, type ReactElement, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createConversationController } from "../../src/conversation/conversation-controller.ts";
import { createConversationsController } from "../../src/inbox/conversations-controller.ts";
import { InboxView, type InboxViewProps } from "../../src/inbox/InboxView.tsx";
import type {
	InboxWorkspaceAccounts,
	InboxWorkspaceComposer,
} from "../../src/inbox/InboxWorkspace.tsx";
import {
	createMailSearchController,
	SEARCH_PAUSE_MS,
} from "../../src/inbox/mail-search-controller.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const text = (value: string) => ({ untrusted: true, text: value });
const FIRST = id(900);
const SECOND = id(901);
const HOSTILE = '<img src=x onerror="alert(1)"><a href="https://example.invalid">open</a>';

function account(accountId = FIRST, overrides: Record<string, unknown> = {}): Account {
	return Account.parse({
		channel: "email",
		id: accountId,
		userId: id(800),
		alias: accountId === FIRST ? "work-mail" : "home-mail",
		mode: "full",
		status: "active",
		deletionDeadline: null,
		historyLimitDays: 30,
		disclosureVersion: 1,
		createdAt: 0,
		pluginInstanceId: id(801),
		address: "owner@example.invalid",
		...overrides,
	});
}
function conversation(value: number, overrides: Record<string, unknown> = {}): Conversation {
	return Conversation.parse({
		channel: "email",
		id: id(value),
		accountId: FIRST,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: value * 10,
		threadId: `thread-${value}`,
		subject: text(`Conversation ${value}`),
		labelIds: [],
		...overrides,
	});
}
/** Message 101 belongs to conversation 1, and so on. */
function message(value: number, overrides: Record<string, unknown> = {}): Message {
	return Message.parse({
		channel: "email",
		id: id(value),
		accountId: FIRST,
		conversationId: id(value % 100),
		direction: "inbound",
		sentAt: value * 10,
		provenance: { via: "plugin", sourceId: id(99), receivedAt: 0 },
		providerRef: { messageId: `message-${value}`, threadId: "thread" },
		from: [{ address: text(`sender${value}@example.invalid`), name: null }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: text(`Subject ${value}`),
		snippet: text("Snippet that is no body"),
		labelIds: [],
		dmarc: "none",
		attachments: [],
		...overrides,
	});
}
function body(value: number, overrides: Partial<MessageBody> = {}): MessageBody {
	return {
		messageId: id(value),
		conversationId: id(value % 100),
		accountId: FIRST,
		body: {
			text: `Body ${value}`,
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [],
		...overrides,
	};
}
const conversations = (
	rows: readonly Conversation[],
	nextBefore: string | null = null,
): ConversationPage => ({
	accountId: rows[0]?.accountId ?? FIRST,
	conversations: rows,
	nextBefore,
});
const messages = (rows: readonly Message[], nextBefore: string | null = null): MessagePage => ({
	conversationId: rows[0]?.conversationId ?? id(1),
	messages: rows,
	nextBefore,
});

type Kind = "list" | "messages" | "body";
interface Request {
	readonly kind: Kind;
	readonly of: string;
	readonly before: string | null | undefined;
	readonly signal: AbortSignal | undefined;
	readonly resolve: (value: never) => void;
	readonly reject: (reason: unknown) => void;
}
interface Harness {
	readonly requests: Request[];
	readonly props: InboxViewProps;
	readonly onSelectAccount: ReturnType<typeof vi.fn<(id: string) => void>>;
	readonly container: HTMLElement;
	update(next: Partial<InboxViewProps>): void;
	/** Answers the latest request, which has to be of this kind. */
	answer(kind: Kind, value: ConversationPage | MessagePage | MessageBody | Error): Promise<void>;
	/** An event arrived. The answer to the new request is still to come. */
	refetch(what?: "conversations" | "conversation"): Promise<void>;
}
const closings: (() => Promise<void>)[] = [];

function mount(overrides: Partial<InboxViewProps> = {}): Harness {
	const requests: Request[] = [];
	function ask<Answer>(kind: Kind) {
		return (of: string, before?: string | null, options?: { readonly signal?: AbortSignal }) => {
			const { promise, resolve, reject } = Promise.withResolvers<Answer>();
			const signal = options?.signal;
			requests.push({ kind, of, before, signal, resolve: resolve as never, reject });
			return promise;
		};
	}
	const list = createConversationsController({ pageConversations: ask<ConversationPage>("list") });
	const readBody = ask<MessageBody>("body");
	const detail = createConversationController({
		pageMessages: ask<MessagePage>("messages"),
		getMessageBody: (messageId, options) => readBody(messageId, undefined, options),
	});
	closings.push(async () => {
		const closing = Promise.all([list.close(), detail.close()]);
		for (const request of requests) request.reject(new Error("Test finished"));
		await closing;
	});
	const onSelectAccount = vi.fn<(id: string) => void>();
	let props: InboxViewProps = {
		accounts: { status: "ready", items: [account(), account(SECOND)] },
		selectedAccountId: FIRST,
		onSelectAccount,
		conversations: list,
		conversation: detail,
		...overrides,
	};
	const view = (): ReactElement => createElement(StrictMode, null, createElement(InboxView, props));
	const result = render(view());
	const update = (next: Partial<InboxViewProps>): void => {
		props = { ...props, ...next };
		result.rerender(view());
	};
	onSelectAccount.mockImplementation((selectedAccountId) => update({ selectedAccountId }));
	return {
		requests,
		get props() {
			return props;
		},
		onSelectAccount,
		container: result.container,
		update,
		async answer(kind, value) {
			await act(async () => {
				await yieldEventLoop();
				const request = requests.at(-1);
				if (request?.kind !== kind) throw new Error(`Expected a request for ${kind}`);
				if (value instanceof Error) request.reject(value);
				else request.resolve(value as never);
				await yieldEventLoop();
			});
		},
		async refetch(what = "conversations") {
			const controller = what === "conversations" ? list : detail;
			await act(async () => {
				controller.refetch(new AbortController().signal).catch(() => {});
				await yieldEventLoop();
			});
		},
	};
}
/** Two conversations, the newer one open with one message and its body. */
async function opened(overrides: Partial<InboxViewProps> = {}): Promise<Harness> {
	const h = mount(overrides);
	await h.answer("list", conversations([conversation(2), conversation(1)]));
	fireEvent.click(row(2));
	await h.answer("messages", messages([message(102)]));
	await h.answer("body", body(102));
	expect(screen.getByText("Body 102")).toBeDefined();
	return h;
}
function button(name: string | RegExp): HTMLElement {
	return screen.getByRole("button", { name });
}
function row(value: number): HTMLElement {
	return within(screen.getByRole("list", { name: "Conversations" })).getByRole("button", {
		name: new RegExp(`^Conversation ${value}Email`),
	});
}
function rowNames(): string[] {
	return within(screen.getByRole("list", { name: "Conversations" }))
		.getAllByRole("button")
		.map((element) => element.querySelector("strong")?.textContent ?? "");
}
function messageRow(value: number): HTMLElement {
	return within(screen.getByRole("list", { name: "Messages" })).getByRole("button", {
		name: new RegExp(`sender${value}@`),
	});
}
/** What a real Enter does on a focused button. */
function press(element: HTMLElement): void {
	element.focus();
	expect(document.activeElement).toBe(element);
	fireEvent.keyDown(element, { key: "Enter" });
	fireEvent.click(element, { detail: 0 });
}

afterEach(async () => {
	cleanup();
	for (const close of closings.splice(0)) await close();
});

// jsdom has no layout. Supply DOM geometry, not a replacement virtualizer.
const rectangle = HTMLElement.prototype.getBoundingClientRect;
const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
beforeAll(() => {
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		return this.classList.contains("inbox-panel__viewport")
			? DOMRect.fromRect({ width: 800, height: 640 })
			: rectangle.call(this);
	});
	Object.defineProperty(HTMLElement.prototype, "clientHeight", {
		configurable: true,
		get(this: HTMLElement) {
			return this.classList.contains("inbox-panel__viewport") ? 640 : 0;
		},
	});
	Object.defineProperty(HTMLElement.prototype, "scrollTo", {
		configurable: true,
		value(this: HTMLElement, options: ScrollToOptions) {
			this.scrollTop = options.top ?? this.scrollTop;
		},
	});
});
afterAll(() => {
	vi.restoreAllMocks();
	for (const [name, descriptor] of [
		["clientHeight", heightDescriptor],
		["scrollTo", scrollDescriptor],
	] as const) {
		if (descriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
		else Object.defineProperty(HTMLElement.prototype, name, descriptor);
	}
});

describe("inbox view", () => {
	it("goes by keyboard from the account to a message and back to its row", async () => {
		const h = mount({ selectedAccountId: null });
		expect(screen.getByText("Choose an account")).toBeDefined();
		expect(h.requests).toHaveLength(0);
		press(button(/work-mail/));
		expect(h.onSelectAccount).toHaveBeenCalledExactlyOnceWith(FIRST);
		expect(button(/work-mail/).getAttribute("aria-current")).toBe("true");
		expect(document.activeElement).toBe(button(/work-mail/));
		expect(screen.getByText("Loading conversations")).toBeDefined();
		await h.answer("list", conversations([conversation(2), conversation(1)]));

		row(2).focus();
		fireEvent.keyDown(row(2), { key: "ArrowDown" });
		press(row(1));
		expect(row(1).getAttribute("aria-current")).toBe("true");
		expect(screen.getByText("Loading messages")).toBeDefined();
		await h.answer("messages", messages([message(201), message(101)]));
		expect(document.activeElement).toBe(row(1));
		expect(messageRow(201).getAttribute("aria-current")).toBe("true");
		expect(screen.getByText("Loading message body")).toBeDefined();
		await h.answer("body", body(201));
		expect(screen.getByText("Body 201")).toBeDefined();

		messageRow(201).focus();
		fireEvent.keyDown(messageRow(201), { key: "ArrowUp" });
		press(messageRow(101));
		await h.answer("body", body(101));
		expect(screen.getByText("Body 101")).toBeDefined();
		expect(screen.queryByText("Body 201")).toBeNull();
		expect(document.activeElement).toBe(messageRow(101));

		press(button("Back to inbox"));
		expect(document.activeElement).toBe(row(1));
		expect(row(1).getAttribute("aria-current")).toBeNull();
		expect(screen.getByText("Choose a conversation")).toBeDefined();
		expect(screen.queryByText("Body 101")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("keeps the focus on its row when new mail arrives above it or in it", async () => {
		const h = mount();
		await h.answer("list", conversations([conversation(2), conversation(1)]));
		const focused = row(1);
		focused.focus();
		await h.refetch();
		expect(document.activeElement).toBe(focused);
		await h.answer("list", conversations([conversation(3), conversation(2), conversation(1)]));
		expect(rowNames()).toEqual(["Conversation 3", "Conversation 2", "Conversation 1"]);
		expect(document.activeElement).toBe(focused);
		await h.refetch();
		await h.answer(
			"list",
			conversations([conversation(1, { lastMessageAt: 99 }), conversation(3), conversation(2)]),
		);
		expect(rowNames()).toEqual(["Conversation 1", "Conversation 3", "Conversation 2"]);
		expect(document.activeElement).toBe(focused);
		await h.refetch();
		await h.answer(
			"list",
			conversations([
				conversation(3, { lastMessageAt: 100 }),
				conversation(1, { lastMessageAt: 99 }),
				conversation(2),
			]),
		);
		expect(rowNames()).toEqual(["Conversation 3", "Conversation 1", "Conversation 2"]);
		expect(document.activeElement).toBe(focused);
		expect(row(1)).toBe(focused);
	});

	it("keeps the open conversation when it leaves the loaded rows", async () => {
		const h = await opened();
		const selected = messageRow(102);
		selected.focus();
		await h.refetch();
		await h.answer("list", conversations([conversation(4), conversation(3)], `30.${id(3)}`));
		expect(rowNames()).toEqual(["Conversation 4", "Conversation 3"]);
		for (const value of [4, 3]) expect(row(value).getAttribute("aria-current")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.getByRole("heading", { name: "Conversation 2" })).toBeDefined();
		expect(screen.getByText("Body 102")).toBeDefined();
		expect(document.activeElement).toBe(selected);

		// Without a row to go back to, the list itself takes the focus.
		press(button("Back to inbox"));
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Inbox" }));
	});

	it("shows the newer title of the open conversation from the list", async () => {
		const h = await opened();
		await h.refetch();
		await h.answer(
			"list",
			conversations([conversation(2, { subject: text("Renamed") }), conversation(1)]),
		);
		expect(screen.getByRole("heading", { name: "Renamed" })).toBeDefined();
		expect(screen.getByText("Body 102")).toBeDefined();
	});

	it("keeps a hostile subject, sender, body and file name as text", async () => {
		const h = mount();
		await h.answer("list", conversations([conversation(1, { subject: text(HOSTILE) })]));
		fireEvent.click(
			within(screen.getByRole("list", { name: "Conversations" })).getByRole("button"),
		);
		const from = [{ address: text("sender@example.invalid"), name: text(HOSTILE) }];
		await h.answer("messages", messages([message(101, { from, subject: text(HOSTILE) })]));
		const base = body(101);
		await h.answer(
			"body",
			body(101, {
				body: {
					...base.body,
					text: HOSTILE,
					links: [{ index: 1, host: "<b>example.invalid</b>" }],
				},
				attachments: [
					{ filename: HOSTILE, mimeType: "text/html", size: 1, sha256: "a".repeat(64) },
					{ filename: null, mimeType: "text/plain", size: 2, sha256: "b".repeat(64) },
				],
			}),
		);
		expect(screen.getAllByText(HOSTILE)).toHaveLength(5);
		expect(screen.getAllByText(`${HOSTILE} <sender@example.invalid>`)).toHaveLength(2);
		expect(screen.getByText("[1] <b>example.invalid</b>")).toBeDefined();
		expect(screen.getByText("Attachment 2")).toBeDefined();
		expect(h.container.querySelector("img,a,b,script,iframe,object,embed,form,[style]")).toBeNull();
		expect(screen.queryByText("Snippet that is no body")).toBeNull();
		expect(screen.queryByRole("button", { name: /^(?:approve|send|cancel)\b/i })).toBeNull();
	});
});

describe("searching the mail", () => {
	type Place = NonNullable<ApiMailSearchHit["place"]>;
	/** Mail 101 belongs to conversation 1, and so on. */
	function hit(value: number, place: Partial<Place> | null = {}): ApiMailSearchHit {
		return {
			messageId: id(value),
			sentAt: value * 10,
			conversation: conversation(value % 100, {
				lastMessageAt: 9000,
			}) as ApiMailSearchHit["conversation"],
			place: place && {
				field: "text",
				before: "The ",
				match: "parcel",
				after: ` of mail ${value}`,
				untrusted: true,
				...place,
			},
		};
	}
	const page = (
		hits: readonly ApiMailSearchHit[],
		changes: Partial<ApiMailSearchPage> = {},
	): ApiMailSearchPage => ({
		accountId: FIRST,
		hits: [...hits],
		nextBefore: null,
		oldestAt: 1000,
		complete: true,
		...changes,
	});
	const field = (): HTMLElement => screen.getByRole("searchbox", { name: "Search mail" });
	const results = (): HTMLElement[] =>
		within(screen.getByRole("list", { name: "Search results" })).getAllByRole("button");
	const status = (): string => {
		const region = screen.getByRole("region", { name: "Search results" });
		return within(region).getAllByRole("status")[0]?.textContent ?? "";
	};

	/** A search whose answers are given in advance, one for each question. */
	async function searching(
		answers: (ApiMailSearchPage | Error)[],
		overrides: Partial<InboxViewProps> = {},
	): Promise<Harness & { readonly questions: unknown[] }> {
		const questions: unknown[] = [];
		const search = createMailSearchController({
			async searchMail(accountId, query, before) {
				questions.push([accountId, query, before]);
				const next = answers.shift() ?? new Error("Nothing more to answer");
				if (next instanceof Error) throw next;
				return next;
			},
		});
		closings.push(() => search.close());
		const h = mount({ search, ...overrides });
		return Object.assign(h, { questions });
	}
	async function type(value: string): Promise<void> {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			fireEvent.change(field(), { target: { value } });
			await act(async () => {
				vi.advanceTimersByTime(SEARCH_PAUSE_MS);
				await yieldEventLoop();
			});
		} finally {
			vi.useRealTimers();
		}
	}

	it("finds a mail, opens it at its message and brings the list back", async () => {
		const h = await searching([page([hit(202), hit(101)])]);
		await h.answer("list", conversations([conversation(2), conversation(1)]));
		expect(screen.queryByRole("searchbox", { name: "Filter loaded conversations" })).toBeNull();
		field().focus();
		await type("parcel");
		expect(h.questions).toEqual([[FIRST, "parcel", null]]);
		expect(status()).toBe("2 mails found");
		expect(screen.queryByRole("list", { name: "Conversations" })).toBeNull();
		expect(results().map((element) => element.textContent)).toEqual([
			"Conversation 2The parcel of mail 2021970-01-01 00:00:02 UTC",
			"Conversation 1The parcel of mail 1011970-01-01 00:00:01 UTC",
		]);
		expect(results()[1]?.querySelector("mark")?.textContent).toBe("parcel");
		expect(document.activeElement).toBe(field());

		press(results()[1] as HTMLElement);
		await h.answer("messages", messages([message(201), message(101)]));
		await h.answer("body", body(101));
		expect(screen.getByText("Body 101")).toBeDefined();
		expect(results().map((element) => element.getAttribute("aria-current"))).toEqual([
			null,
			"true",
		]);

		field().focus();
		fireEvent.keyDown(field(), { key: "Escape" });
		expect(document.activeElement).toBe(field());
		expect((field() as HTMLInputElement).value).toBe("");
		expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
		expect(rowNames()).toEqual(["Conversation 2", "Conversation 1"]);
		expect(row(1).getAttribute("aria-current")).toBe("true");
		expect(screen.getByText("Body 101")).toBeDefined();
	});

	it("goes back from the conversation to what was found", async () => {
		const h = await searching([page([hit(202), hit(101)])]);
		await h.answer("list", conversations([conversation(2)]));
		await type("parcel");
		press(results()[1] as HTMLElement);
		await h.answer("messages", messages([message(101)]));
		await h.answer("body", body(101));
		press(button("Back to inbox"));
		expect(document.activeElement).toBe(results()[1]);
		expect(screen.getByText("Choose a conversation")).toBeDefined();
		expect(status()).toBe("2 mails found");
	});

	it("moves between the mails by the arrow keys", async () => {
		const h = await searching([page([hit(303), hit(202), hit(101)])]);
		await h.answer("list", conversations([conversation(1)]));
		await type("parcel");
		const [first, second, third] = results() as [HTMLElement, HTMLElement, HTMLElement];
		first.focus();
		for (const [key, target] of [
			["ArrowDown", second],
			["ArrowDown", third],
			["ArrowDown", third],
			["ArrowUp", second],
			["Home", first],
			["ArrowUp", first],
			["End", third],
		] as const) {
			fireEvent.keyDown(document.activeElement as Element, { key });
			expect(document.activeElement).toBe(target);
		}
		fireEvent.keyDown(third, { key: "Home", ctrlKey: true });
		expect(document.activeElement).toBe(third);
	});

	it("keeps what a mail says as text, and says where the words stand", async () => {
		const hostile = { before: HOSTILE, match: HOSTILE, after: HOSTILE };
		const h = await searching([
			page([
				hit(303, hostile),
				hit(202, { field: "people", before: "", match: "Zoë", after: " z@example.invalid" }),
				hit(101, { field: "subject", before: "Re: ", match: "parcel", after: "" }),
			]),
		]);
		await h.answer("list", conversations([conversation(1)]));
		await type("parcel");
		const [first, second, third] = results();
		expect(first?.textContent).toContain(`${HOSTILE}${HOSTILE}${HOSTILE}`);
		expect(h.container.querySelector("img,a,b,script,iframe,object,embed,form,[style]")).toBeNull();
		expect(second?.textContent).toContain("Name or address: Zoë z@example.invalid");
		expect(third?.textContent).toContain("Subject: Re: parcel");
	});

	it("adds older mail below", async () => {
		const older = `2020.${id(202)}.${"0".repeat(32)}`;
		const h = await searching([page([hit(202)], { nextBefore: older }), page([hit(101)])]);
		await h.answer("list", conversations([conversation(1)]));
		await type("parcel");
		expect(status()).toBe("The newest 1 mail found");
		await act(async () => {
			press(button("Show more results"));
			await yieldEventLoop();
		});
		expect(h.questions.at(-1)).toEqual([FIRST, "parcel", older]);
		expect(status()).toBe("2 mails found");
		expect(screen.queryByRole("button", { name: "Show more results" })).toBeNull();
		// The button is gone. Another Enter must not end the search.
		expect(document.activeElement).toBe(results()[0]);
	});

	it("says what was searched, and what may be missing", async () => {
		const h = await searching([
			page([], { complete: false }),
			page([], { oldestAt: null }),
			new ApiClientError("INVALID_REQUEST"),
			new ApiClientError("NOT_FOUND"),
			page([hit(101, null)]),
		]);
		await h.answer("list", conversations([conversation(1)]));
		await type("none");
		expect(status()).toBe("No mail found.");
		expect(screen.getByText(/still loading older mail/)).toBeDefined();
		expect(
			screen.getByText(
				"Your hub searches the mail whose text it keeps, back to 1970-01-01 00:00:01 UTC, " +
					"without trash and spam. It finds other mail from the list again once you open it.",
			),
		).toBeDefined();
		await type("nothing");
		expect(
			screen.getByText(
				"Your hub keeps no text of this account's mail, so it has nothing to search.",
			),
		).toBeDefined();
		expect(screen.queryByText(/still loading older mail/)).toBeNull();
		await type("..");
		expect(status()).toBe("Type a letter or a number to search.");
		await type("too many");
		expect(status()).toBe("That's too much for one search. Try fewer words.");
		await type("unknown");
		expect(status()).toBe("The search isn't available.");
		await act(async () => {
			press(button("Search again"));
			await yieldEventLoop();
		});
		expect(status()).toBe("1 mail found");
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Search results" }));
		press(button("Clear search"));
		expect(document.activeElement).toBe(field());
		expect(rowNames()).toEqual(["Conversation 1"]);
	});

	it("asks before it leaves a reply, but not within the open conversation", async () => {
		const confirmLeave = vi.fn(async () => false);
		const h = await searching([page([hit(202), hit(102), hit(101)])], { confirmLeave });
		await h.answer("list", conversations([conversation(2), conversation(1)]));
		fireEvent.click(row(2));
		await act(yieldEventLoop);
		expect(h.requests.at(-1)?.kind).toBe("list");
		confirmLeave.mockResolvedValue(true);
		fireEvent.click(row(2));
		await h.answer("messages", messages([message(202), message(102)]));
		await h.answer("body", body(202));
		confirmLeave.mockClear();
		confirmLeave.mockResolvedValue(false);

		await type("parcel");
		press(results()[1] as HTMLElement);
		await h.answer("body", body(102));
		expect(screen.getByText("Body 102")).toBeDefined();
		expect(confirmLeave).not.toHaveBeenCalled();
		press(results()[2] as HTMLElement);
		await act(yieldEventLoop);
		expect(confirmLeave).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Body 102")).toBeDefined();
		expect(screen.getByRole("heading", { name: "Conversation 2" })).toBeDefined();
	});

	it("starts empty with another account, and leaves chat its filter", async () => {
		const chat = Account.parse({
			channel: "chat",
			id: SECOND,
			userId: id(800),
			alias: "team-chat",
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 0,
			pluginInstanceId: id(801),
			teamId: "DYTEST-team",
			selfUserId: "DYTEST-user",
		});
		const h = await searching([page([hit(101)])], {
			accounts: { status: "ready", items: [account(), chat] },
		});
		await h.answer("list", conversations([conversation(1)]));
		await type("parcel");
		expect(results()).toHaveLength(1);
		press(button(/team-chat/));
		expect(screen.queryByRole("searchbox", { name: "Search mail" })).toBeNull();
		expect(screen.queryByRole("region", { name: "Search results" })).toBeNull();
		await h.answer("list", { accountId: SECOND, conversations: [], nextBefore: null });
		expect(screen.getByRole("searchbox", { name: "Filter loaded conversations" })).toBeDefined();
		expect(screen.getByText(/those of the last 30 days and new ones/)).toBeDefined();
		expect(screen.queryByText(/only in Gmail/)).toBeNull();
		press(button(/work-mail/));
		await h.answer("list", conversations([conversation(1)]));
		expect((field() as HTMLInputElement).value).toBe("");
		expect(h.questions).toHaveLength(1);
	});
});

describe("message bodies", () => {
	async function openedWith(answer: MessageBody | Error): Promise<Harness> {
		const h = mount();
		await h.answer("list", conversations([conversation(1)]));
		fireEvent.click(row(1));
		await h.answer("messages", messages([message(101)]));
		await h.answer("body", answer);
		return h;
	}
	const cleaned = body(101).body;

	it("says that a body was withheld and still lists its attachments", async () => {
		await openedWith(
			body(101, {
				body: { ...cleaned, text: "", removals: { ...cleaned.removals, truncated: 1 } },
				bodyRefusal: "STRUCTURE_LIMIT",
				attachments: [
					{ filename: "report.pdf", mimeType: "application/pdf", size: 3, sha256: "a".repeat(64) },
				],
			}),
		);
		expect(screen.getByRole("alert").textContent).toBe(
			"The message body exceeds the structure limit. The body has been withheld.",
		);
		expect(screen.getByText("report.pdf")).toBeDefined();
		expect(screen.queryByText(/shortened/)).toBeNull();
		expect(screen.queryByText("This message has no displayable body.")).toBeNull();
	});

	it("says that a body was shortened", async () => {
		await openedWith(
			body(101, { body: { ...cleaned, removals: { ...cleaned.removals, truncated: 9 } } }),
		);
		expect(screen.getByText("This message is shortened. Its end isn't shown.")).toBeDefined();
		expect(screen.getByText("Body 101")).toBeDefined();
	});

	it("says that a message is gone", async () => {
		await openedWith(new ApiClientError("NOT_FOUND"));
		expect(screen.getByRole("alert").textContent).toBe("This message is no longer available.");
		expect(screen.queryByText("This message has no displayable body.")).toBeNull();
	});

	it("offers another try after a failure and keeps the keyboard in the conversation", async () => {
		const h = await openedWith(new ApiClientError("UNAVAILABLE"));
		expect(screen.getByRole("alert").textContent).toBe("The message couldn't be loaded.");
		press(button("Try again"));
		expect(screen.getByText("Loading message body")).toBeDefined();
		expect(document.activeElement).toBe(messageRow(101));
		await h.answer("body", body(101));
		expect(screen.getByText("Body 101")).toBeDefined();
		expect(screen.queryByRole("alert")).toBeNull();
	});
});

describe("pages and refreshes on screen", () => {
	it("adds more conversations and hands the focus on when there are no more", async () => {
		const h = mount();
		await h.answer("list", conversations([conversation(3)], `30.${id(3)}`));
		press(button("Show more conversations"));
		expect(screen.getByText("Loading more conversations").getAttribute("role")).toBe("status");
		expect(button("Show more conversations").getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(button("Show more conversations"));
		await h.answer("list", new ApiClientError("UNAVAILABLE"));
		expect(screen.getByRole("alert").textContent).toBe("More conversations couldn't be loaded.");
		press(button("Show more conversations"));
		await h.answer("list", conversations([conversation(2)], `20.${id(2)}`));
		expect(rowNames()).toEqual(["Conversation 3", "Conversation 2"]);
		expect(document.activeElement).toBe(button("Show more conversations"));
		press(button("Show more conversations"));
		await h.answer("list", conversations([conversation(1)]));
		expect(screen.queryByRole("button", { name: "Show more conversations" })).toBeNull();
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Inbox" }));
	});

	it("says at the end of the list which mail is only in Gmail", async () => {
		const sentence =
			"Some mail is only in Gmail: what was more than seven days old when your hub found it, " +
			"mail over 5 MB, and what goes beyond 1,000 mails or 256 MB in a week.";
		const h = mount();
		await h.answer("list", conversations([conversation(2)], `20.${id(2)}`));
		expect(screen.queryByText(sentence)).toBeNull();
		press(button("Show more conversations"));
		await h.answer("list", conversations([conversation(1)]));
		expect(screen.getByText(sentence)).toBeDefined();
	});

	it("puts older messages above and hands the focus to the open one at the end", async () => {
		const h = mount();
		await h.answer("list", conversations([conversation(1)]));
		fireEvent.click(row(1));
		await h.answer("messages", messages([message(201)], `2010.${id(201)}`));
		await h.answer("body", body(201));
		press(button("Show older messages"));
		await h.answer("messages", messages([message(101)]));
		const names = within(screen.getByRole("list", { name: "Messages" }))
			.getAllByRole("button")
			.map((element) => element.querySelector("bdi")?.textContent);
		expect(names).toEqual(["sender101@example.invalid", "sender201@example.invalid"]);
		expect(document.activeElement).toBe(messageRow(201));
	});

	it("keeps old rows on screen while a refresh runs and says when it failed", async () => {
		const h = await opened();
		await h.refetch();
		expect(rowNames()).toEqual(["Conversation 2", "Conversation 1"]);
		expect(screen.getByText("Updating").getAttribute("role")).toBeNull();
		await h.answer("list", new ApiClientError("UNAVAILABLE"));
		expect(screen.getByRole("alert").textContent).toBe("These conversations may be out of date.");
		expect(rowNames()).toEqual(["Conversation 2", "Conversation 1"]);
		expect(screen.getByText("Body 102")).toBeDefined();
		press(button("Update conversations"));
		expect(document.activeElement).toBe(row(2));
		await h.answer("list", conversations([conversation(2)]));
		expect(rowNames()).toEqual(["Conversation 2"]);
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("retries the first pages in place", async () => {
		const h = mount();
		await h.answer("list", new ApiClientError("UNAVAILABLE"));
		expect(screen.getByRole("alert").textContent).toBe("Conversations unavailable");
		press(button("Retry conversations"));
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Inbox" }));
		await h.answer("list", conversations([conversation(1)]));
		fireEvent.click(row(1));
		await h.answer("messages", new ApiClientError("UNAVAILABLE"));
		expect(screen.getByRole("alert").textContent).toBe("Messages unavailable");
		press(button("Retry messages"));
		expect(document.activeElement).toBe(button("Back to inbox"));
		await h.answer("messages", messages([message(101)]));
		expect(messageRow(101)).toBeDefined();
	});

	it("says that an older hub may not know the conversations, and tries again", async () => {
		const h = mount();
		await h.answer("list", new ApiClientError("NOT_FOUND"));
		expect(screen.getByRole("alert").textContent).toBe("Conversations unavailable");
		expect(screen.getByText(/^If this stays, update your hub\./)).toBeDefined();
		expect(screen.queryByText(/has no messages yet/)).toBeNull();
		press(button("Retry conversations"));
		await h.answer("list", conversations([conversation(1)]));
		expect(rowNames()).toEqual(["Conversation 1"]);
		expect(screen.queryByText(/update your hub/)).toBeNull();
	});

	it("says when the open conversation is gone and offers the way back", async () => {
		const h = await opened();
		await h.refetch("conversation");
		await h.answer("messages", new ApiClientError("NOT_FOUND"));
		expect(screen.getByRole("alert").textContent).toBe("This conversation is no longer available.");
		expect(screen.queryByText("Body 102")).toBeNull();
		press(button("Back to inbox"));
		expect(document.activeElement).toBe(row(2));
		expect(screen.queryByRole("alert")).toBeNull();
	});
});

describe("accounts", () => {
	it("drops the former account's mail at once and never mixes two accounts", async () => {
		const h = await opened();
		const alerts = vi.fn();
		const observer = new MutationObserver(() => {
			if (h.container.querySelector('[role="alert"]') !== null) alerts();
		});
		observer.observe(h.container, { childList: true, subtree: true });
		press(button(/home-mail/));
		expect(screen.getByText("Loading conversations")).toBeDefined();
		expect(screen.queryByText("Body 102")).toBeNull();
		expect(screen.getByText("Choose a conversation")).toBeDefined();
		expect(document.activeElement).toBe(button(/home-mail/));
		await h.answer("list", conversations([conversation(5, { accountId: SECOND })]));
		expect(rowNames()).toEqual(["Conversation 5"]);
		observer.disconnect();
		expect(alerts).not.toHaveBeenCalled();
	});

	it("doesn't show a conversation of another account that was opened elsewhere", async () => {
		const h = mount();
		await h.answer("list", conversations([conversation(1)]));
		act(() => h.props.conversation.open(conversation(5, { accountId: SECOND })));
		expect(screen.getByText("Choose a conversation")).toBeDefined();
		expect(screen.queryByText("Conversation 5")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(rowNames()).toEqual(["Conversation 1"]);
	});

	it("keeps everything on screen while the accounts are read again", async () => {
		const h = await opened();
		row(2).focus();
		h.update({ accounts: { status: "loading" } });
		expect(document.activeElement).toBe(row(2));
		expect(screen.getByText("Body 102")).toBeDefined();
		const retry = vi.fn();
		h.update({ accounts: { status: "error", retry } });
		expect(screen.getByRole("alert").textContent).toBe("The accounts may be out of date.");
		expect(screen.getByText("Body 102")).toBeDefined();
		press(button("Update accounts"));
		expect(retry).toHaveBeenCalledExactlyOnceWith();
		const renamed = account(FIRST, { alias: "new-name" });
		h.update({ accounts: { status: "ready", items: [renamed, account(SECOND)] } });
		expect(document.activeElement).toBe(button(/new-name/));
		expect(screen.getByText("Body 102")).toBeDefined();
		expect(h.requests).toHaveLength(3);
	});

	it.each([
		["loading", { status: "loading" }, "Loading accounts"],
		["unavailable", { status: "error", retry: () => {} }, "Accounts unavailable"],
		["empty", { status: "ready", items: [] }, "No accounts"],
	] satisfies [string, InboxWorkspaceAccounts, string][])(
		"asks for no mail while the accounts are %s",
		async (_name, accounts, label) => {
			const h = mount({ accounts });
			await act(yieldEventLoop);
			expect(screen.getByText(label)).toBeDefined();
			expect(h.requests).toHaveLength(0);
		},
	);

	it("asks for another account when the selected one is no longer there", async () => {
		const h = await opened();
		h.update({ accounts: { status: "ready", items: [account(SECOND)] } });
		expect(screen.getByText("Choose an account")).toBeDefined();
		expect(screen.queryByText("Body 102")).toBeNull();
		expect(h.props.conversation.getSnapshot().status).toBe("none");
		expect(h.props.conversations.getSnapshot().status).toBe("idle");
	});

	it.each([
		[
			"paused",
			{ status: "paused" },
			"This account is paused, so new messages don't arrive until it runs again.",
		],
		[
			"disconnected",
			{ status: "credential_lost", deletionDeadline: 86_400_000 },
			"This account is disconnected: reconnect it by 1970-01-02 00:00:00 UTC, or its messages are deleted here.",
		],
		[
			"leaving",
			{ status: "disconnecting" },
			"This account is being removed together with its messages.",
		],
		[
			"empty",
			{},
			"This account has no messages yet: those of the last 7 days and new ones appear here by themselves.",
		],
		[
			"empty one-day",
			{ historyLimitDays: 1 },
			"This account has no messages yet: those of the last day and new ones appear here by themselves.",
		],
	])("explains a %s account in one sentence", async (_name, overrides, sentence) => {
		const h = mount({ accounts: { status: "ready", items: [account(FIRST, overrides)] } });
		if (!("status" in overrides)) expect(screen.queryByText(sentence)).toBeNull();
		await h.answer("list", conversations([]));
		expect(screen.getByText(sentence)).toBeDefined();
		expect(screen.getByText("No conversations")).toBeDefined();
		expect(screen.queryByRole("alert")).toBeNull();
		await h.refetch();
		await h.answer("list", conversations([conversation(1)]));
		expect(screen.queryByText(sentence) === null).toBe(!("status" in overrides));
	});
});

describe("leaving the open conversation", () => {
	it("asks first and keeps the conversation when the owner stays", async () => {
		const h = await opened();
		const answers: ((leave: boolean) => void)[] = [];
		const confirmLeave = vi.fn(() => {
			const { promise, resolve } = Promise.withResolvers<boolean>();
			answers.push(resolve);
			return promise;
		});
		const answer = (leave: boolean): Promise<void> =>
			act(async () => {
				answers.at(-1)?.(leave);
				await yieldEventLoop();
			});
		h.update({ confirmLeave });
		press(row(2));
		expect(confirmLeave).not.toHaveBeenCalled();

		for (const leave of [() => press(row(1)), () => press(button("Back to inbox"))]) {
			confirmLeave.mockClear();
			leave();
			const focused = document.activeElement;
			expect(confirmLeave).toHaveBeenCalledExactlyOnceWith();
			expect(screen.getByText("Body 102")).toBeDefined();
			await answer(false);
			expect(screen.getByText("Body 102")).toBeDefined();
			expect(row(2).getAttribute("aria-current")).toBe("true");
			expect(document.activeElement).toBe(focused);
		}
		expect(h.requests).toHaveLength(3);

		press(row(1));
		await answer(true);
		expect(row(1).getAttribute("aria-current")).toBe("true");
		await h.answer("messages", messages([message(101)]));
		await h.answer("body", body(101));
		expect(screen.getByText("Body 101")).toBeDefined();
		press(button("Back to inbox"));
		await answer(true);
		expect(screen.getByText("Choose a conversation")).toBeDefined();
		expect(document.activeElement).toBe(row(1));
	});
});

describe("the reply draft", () => {
	it("has none by default and takes only a bundle for what is open", async () => {
		const h = await opened();
		const reply = screen.getByRole("region", { name: "Reply draft" });
		expect(within(reply).getByText("No reply draft")).toBeDefined();
		const retry = vi.fn();
		const composer = (accountId: string, conversationId: string): InboxWorkspaceComposer => ({
			accountId,
			conversationId,
			status: "error",
			retry,
		});
		for (const other of [composer(SECOND, id(2)), composer(FIRST, id(1))]) {
			h.update({ composer: other });
			expect(within(reply).getByText("Loading reply draft")).toBeDefined();
			expect(screen.getByText("Body 102")).toBeDefined();
		}
		h.update({ composer: composer(FIRST, id(2)) });
		fireEvent.click(within(reply).getByRole("button", { name: "Retry reply draft" }));
		expect(retry).toHaveBeenCalledExactlyOnceWith();
	});
});
