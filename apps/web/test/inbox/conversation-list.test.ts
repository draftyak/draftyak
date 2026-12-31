import { Conversation } from "@draftyak/protocol/entities/conversation";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConversationList, type ConversationListProps } from "../../src/inbox/ConversationList.tsx";
import { createListPlace } from "../../src/inbox/list-place.ts";

const id = (value: number): string => String(value).padStart(26, "0");
const text = (value: string) => ({ untrusted: true, text: value });
function email(overrides: Record<string, unknown> = {}): Conversation {
	return Conversation.parse({
		channel: "email",
		id: id(1),
		accountId: id(20),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: 0,
		threadId: "thread-1",
		subject: text("A real subject"),
		labelIds: [],
		...overrides,
	});
}
function chat(overrides: Record<string, unknown> = {}): Conversation {
	return Conversation.parse({
		channel: "chat",
		id: id(2),
		accountId: id(21),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: true,
		lastMessageAt: null,
		channelId: "channel-1",
		name: text("Team chat"),
		type: "public",
		external: true,
		shared: true,
		memberCount: 3,
		channelArchived: true,
		member: false,
		...overrides,
	});
}
function view(overrides: Partial<ConversationListProps> = {}): ReactElement {
	return createElement(ConversationList, {
		data: { status: "ready", items: [email()] },
		selectedConversationId: null,
		intents: { selectConversation: vi.fn(), retry: vi.fn() },
		...overrides,
	});
}
afterEach(cleanup);

// jsdom has no layout. Supply DOM geometry, not a replacement virtualizer.
const rectangle = HTMLElement.prototype.getBoundingClientRect;
const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(
	HTMLElement.prototype,
	"scrollHeight",
);
const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
const scrollTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop");
const scrollTops = new WeakMap<HTMLElement, number>();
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
	Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
		configurable: true,
		get(this: HTMLElement) {
			const size = this.querySelector("[aria-setsize]")?.getAttribute("aria-setsize");
			return this.classList.contains("inbox-panel__viewport")
				? Math.max(640, Number(size ?? 0) * 320)
				: 0;
		},
	});
	// Like a browser, a list that gets shorter limits how far it is scrolled.
	Object.defineProperty(HTMLElement.prototype, "scrollTop", {
		configurable: true,
		get(this: HTMLElement) {
			this.scrollTop = scrollTops.get(this) ?? 0;
			return scrollTops.get(this);
		},
		set(this: HTMLElement, value: number) {
			const end = this.scrollHeight - this.clientHeight;
			scrollTops.set(this, Math.max(0, Math.min(value, end)));
		},
	});
	Object.defineProperty(HTMLElement.prototype, "scrollTo", {
		configurable: true,
		value(this: HTMLElement, options: ScrollToOptions | number, top?: number) {
			this.scrollTop = typeof options === "number" ? (top ?? 0) : (options.top ?? this.scrollTop);
		},
	});
});
afterAll(() => {
	vi.restoreAllMocks();
	for (const [name, descriptor] of [
		["clientHeight", heightDescriptor],
		["scrollHeight", scrollHeightDescriptor],
		["scrollTop", scrollTopDescriptor],
		["scrollTo", scrollDescriptor],
	] as const) {
		if (descriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, name);
		else Object.defineProperty(HTMLElement.prototype, name, descriptor);
	}
});

describe("conversation list", () => {
	it("distinguishes loading, retryable error and genuinely empty data", () => {
		const retry = vi.fn();
		const intents = { selectConversation: vi.fn(), retry };
		const result = render(view({ data: { status: "loading" }, intents }));
		expect(screen.getByRole("status").textContent).toBe("Loading conversations");
		expect(screen.queryByRole("list")).toBeNull();
		result.rerender(view({ data: { status: "error" }, intents }));
		expect(screen.getByRole("alert").textContent).toBe("Conversations unavailable");
		fireEvent.click(screen.getByRole("button", { name: "Retry conversations" }));
		expect(retry).toHaveBeenCalledTimes(1);
		result.rerender(view({ data: { status: "ready", items: [] }, intents }));
		expect(screen.getByText("No conversations")).toBeDefined();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("list")).toBeNull();
	});

	it("projects actual email/chat fields and selection without mutation controls", () => {
		const first = email({
			archived: true,
			subject: { ...text("Truncated subject"), truncated: true },
		});
		render(
			view({ data: { status: "ready", items: [first, chat()] }, selectedConversationId: first.id }),
		);
		const rows = within(screen.getByRole("list", { name: "Conversations" })).getAllByRole("button");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.getAttribute("aria-current")).toBe("true");
		expect(rows[1]?.getAttribute("aria-current")).toBeNull();
		expect(rows[0]?.querySelector("time")?.getAttribute("datetime")).toBe(
			"1970-01-01T00:00:00.000Z",
		);
		expect(rows[1]?.querySelector("time")).toBeNull();
		for (const label of [
			"Email",
			"Unread",
			"Archived in inbox",
			"Title truncated",
			"Chat",
			"Read",
			"External channel",
			"Shared channel",
			"Channel archived",
			"Not a member",
			"Time unavailable",
		])
			expect(screen.getByText(label, { exact: true })).toBeDefined();
		expect(screen.queryByRole("checkbox")).toBeNull();
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.queryByRole("button", { name: /approve|send|archive conversation/i })).toBeNull();
	});

	it("renders hostile titles as isolated text and emits only the validated ID", () => {
		const hostile = '<img src=x onerror="alert(1)"><a href="https://example.invalid">open</a>';
		const selectConversation = vi.fn();
		const { container } = render(
			view({
				data: { status: "ready", items: [email({ subject: text(hostile) })] },
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		const value = screen.getByText(hostile, { exact: true });
		expect(value.tagName).toBe("BDI");
		expect(value.textContent).toBe(hostile);
		expect(container.querySelector("img,a,script,iframe,object")).toBeNull();
		fireEvent.click(
			within(screen.getByRole("list", { name: "Conversations" })).getByRole("button"),
		);
		expect(selectConversation).toHaveBeenCalledExactlyOnceWith(id(1));
	});

	it("refuses duplicate or malformed entities as a whole and removes old controls", () => {
		const selectConversation = vi.fn();
		const intents = { selectConversation, retry: vi.fn() };
		const result = render(view({ intents }));
		for (const items of [
			[email(), email()],
			[
				email(),
				{
					...email({ id: id(3) }),
					subject: { untrusted: true, text: 1 },
				} as unknown as Conversation,
			],
		]) {
			result.rerender(view({ data: { status: "ready", items }, intents }));
			expect(screen.getByRole("alert").textContent).toBe("Conversations unavailable");
			expect(screen.queryByRole("list")).toBeNull();
			expect(screen.queryByText("A real subject")).toBeNull();
		}
		expect(selectConversation).not.toHaveBeenCalled();
	});

	it("moves focus without selecting and preserves native keyboard activation", () => {
		const selectConversation = vi.fn();
		render(
			view({
				data: { status: "ready", items: [email(), email({ id: id(2) }), email({ id: id(3) })] },
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		const buttons = within(screen.getByRole("list", { name: "Conversations" })).getAllByRole(
			"button",
		);
		const first = buttons[0],
			second = buttons[1],
			last = buttons[2];
		if (!first || !second || !last) throw new Error("DYTEST missing native conversation controls");
		first.focus();
		expect(fireEvent.keyDown(first, { key: "ArrowDown", shiftKey: true })).toBe(true);
		expect(document.activeElement).toBe(first);
		expect(fireEvent.keyDown(first, { key: "ArrowDown" })).toBe(false);
		expect(document.activeElement).toBe(second);
		expect(fireEvent.keyDown(second, { key: "End", shiftKey: true })).toBe(true);
		expect(document.activeElement).toBe(second);
		fireEvent.keyDown(second, { key: "End" });
		expect(document.activeElement).toBe(last);
		fireEvent.keyDown(last, { key: "Home" });
		expect(document.activeElement).toBe(first);
		expect(selectConversation).not.toHaveBeenCalled();
		for (const key of ["Enter", " "]) {
			const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
			fireEvent(first, event);
			expect(event.defaultPrevented).toBe(false);
			fireEvent.click(first, { detail: 0 });
		}
		expect(selectConversation.mock.calls).toEqual([[id(1)], [id(1)]]);
		expect(first.tagName).toBe("BUTTON");
		expect(first.getAttribute("type")).toBe("button");
	});

	it("uses truthful fallbacks for blank labels and unsupported date ranges", () => {
		render(
			view({
				data: {
					status: "ready",
					items: [
						email({ subject: text("   "), lastMessageAt: Number.MAX_SAFE_INTEGER }),
						chat({ name: null, type: "dm" }),
					],
				},
			}),
		);
		expect(screen.getByText("(No subject)")).toBeDefined();
		expect(screen.getByText("Unnamed chat")).toBeDefined();
		expect(screen.getAllByText("Time unavailable").map((element) => element.localName)).toEqual([
			"span",
			"span",
		]);
	});
});

function manyConversations(count = 1000): Conversation[] {
	return Array.from({ length: count }, (_, index) =>
		email({
			id: id(index + 1),
			subject: text(`Conversation ${index + 1}`),
		}),
	);
}

describe("loaded conversation filtering", () => {
	function filterInput(): HTMLInputElement {
		const element = screen.getByRole("searchbox", { name: "Filter loaded conversations" });
		if (!(element instanceof HTMLInputElement)) throw new Error("Expected the loaded filter input");
		return element;
	}
	function filterBy(value: string): void {
		fireEvent.change(filterInput(), { target: { value } });
	}
	function rows(): HTMLElement[] {
		return within(screen.getByRole("list", { name: "Conversations" })).getAllByRole("button");
	}

	it("matches loaded subjects and conversation names without case or surrounding-space sensitivity", () => {
		const selectConversation = vi.fn();
		const retry = vi.fn();
		render(
			view({
				data: {
					status: "ready",
					items: [
						email({ subject: text("Quarterly ROADMAP") }),
						chat({ name: text("Support Group") }),
						email({ id: id(3), subject: text("Daily summary") }),
					],
				},
				intents: { selectConversation, retry },
			}),
		);
		expect(
			screen.getByText("Filter by subject or conversation name", { exact: true }),
		).toBeDefined();
		filterBy("  roadmap  ");
		expect(rows()).toHaveLength(1);
		expect(screen.getByText("Quarterly ROADMAP", { exact: true })).toBeDefined();
		expect(screen.queryByText("Support Group", { exact: true })).toBeNull();
		expect(screen.queryByText("Daily summary", { exact: true })).toBeNull();
		filterBy("sUpPoRt");
		expect(rows()).toHaveLength(1);
		expect(screen.getByText("Support Group", { exact: true })).toBeDefined();
		expect(screen.queryByText("Quarterly ROADMAP", { exact: true })).toBeNull();
		filterBy("   ");
		expect(rows()).toHaveLength(3);
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it.each(["Planning", "no matching loaded title"])(
		"clears %s on Escape without selecting or changing loaded row state",
		(query) => {
			const parentKeyDown = vi.fn();
			const selectConversation = vi.fn();
			const retry = vi.fn();
			const items = [email({ subject: text("Planning") }), chat({ name: text("Support Group") })];
			const initialRows = items.map(({ id, read }) => ({ id, read }));
			render(
				createElement(
					"div",
					{ onKeyDown: parentKeyDown },
					view({
						data: { status: "ready", items },
						selectedConversationId: id(2),
						intents: { selectConversation, retry },
					}),
				),
			);
			const search = filterInput();
			search.focus();
			filterBy(query);
			expect(search.value).toBe(query);
			expect(document.activeElement).toBe(search);
			expect(screen.queryByText("Support Group", { exact: true })).toBeNull();
			const escapeEvent = new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			});
			fireEvent(search, escapeEvent);

			expect(escapeEvent.defaultPrevented).toBe(true);
			expect(parentKeyDown).not.toHaveBeenCalled();
			expect(filterInput()).toBe(search);
			expect(search.value).toBe("");
			expect(document.activeElement).toBe(search);
			expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
			expect(rows()).toHaveLength(2);
			const planning = screen.getByText("Planning", { exact: true }).closest("button");
			const support = screen.getByText("Support Group", { exact: true }).closest("button");
			if (planning === null || support === null)
				throw new Error("Expected the restored loaded conversation controls");
			expect(planning.getAttribute("aria-current")).toBeNull();
			expect(support.getAttribute("aria-current")).toBe("true");
			expect(within(planning).getByText("Unread", { exact: true })).toBeDefined();
			expect(within(support).getByText("Read", { exact: true })).toBeDefined();
			expect(items.map(({ id, read }) => ({ id, read }))).toEqual(initialRows);
			expect(selectConversation).not.toHaveBeenCalled();
			expect(retry).not.toHaveBeenCalled();

			fireEvent.click(planning);
			fireEvent.click(support);
			expect(selectConversation.mock.calls).toEqual([[id(1)], [id(2)]]);
		},
	);

	it.each(["isComposing", "altKey", "ctrlKey", "metaKey", "shiftKey"] as const)(
		"leaves %s Escape unconsumed in a nonempty filter",
		(flag) => {
			const parentKeyDown = vi.fn();
			const selectConversation = vi.fn();
			const retry = vi.fn();
			render(
				createElement(
					"div",
					{ onKeyDown: parentKeyDown },
					view({ intents: { selectConversation, retry } }),
				),
			);
			filterBy("A real subject");
			const search = filterInput();
			search.focus();
			const escapeEvent = new KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
				[flag]: true,
			});
			expect(escapeEvent[flag]).toBe(true);
			fireEvent(search, escapeEvent);

			expect(escapeEvent.defaultPrevented).toBe(false);
			expect(parentKeyDown).toHaveBeenCalledTimes(1);
			expect(search.value).toBe("A real subject");
			expect(document.activeElement).toBe(search);
			expect(rows()).toHaveLength(1);
			expect(selectConversation).not.toHaveBeenCalled();
			expect(retry).not.toHaveBeenCalled();
		},
	);

	it("leaves an already prevented Escape unchanged in a nonempty filter", () => {
		const parentKeyDown = vi.fn();
		const selectConversation = vi.fn();
		const retry = vi.fn();
		render(
			createElement(
				"div",
				{ onKeyDown: parentKeyDown },
				view({ intents: { selectConversation, retry } }),
			),
		);
		filterBy("A real subject");
		const search = filterInput();
		search.focus();
		const escapeEvent = new KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
		});
		escapeEvent.preventDefault();
		expect(escapeEvent.defaultPrevented).toBe(true);
		fireEvent(search, escapeEvent);

		expect(escapeEvent.defaultPrevented).toBe(true);
		expect(parentKeyDown).toHaveBeenCalledTimes(1);
		expect(search.value).toBe("A real subject");
		expect(document.activeElement).toBe(search);
		expect(rows()).toHaveLength(1);
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it("leaves Escape unconsumed when the filter is empty", () => {
		const parentKeyDown = vi.fn();
		const selectConversation = vi.fn();
		const retry = vi.fn();
		render(
			createElement(
				"div",
				{ onKeyDown: parentKeyDown },
				view({ intents: { selectConversation, retry } }),
			),
		);
		const search = filterInput();
		search.focus();
		const escapeEvent = new KeyboardEvent("keydown", {
			key: "Escape",
			bubbles: true,
			cancelable: true,
		});
		fireEvent(search, escapeEvent);

		expect(escapeEvent.defaultPrevented).toBe(false);
		expect(parentKeyDown).toHaveBeenCalledTimes(1);
		expect(search.value).toBe("");
		expect(document.activeElement).toBe(search);
		expect(rows()).toHaveLength(1);
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it.each(["Enter", "ArrowDown"])("leaves %s unconsumed in a nonempty filter", (key) => {
		const parentKeyDown = vi.fn();
		const selectConversation = vi.fn();
		const retry = vi.fn();
		render(
			createElement(
				"div",
				{ onKeyDown: parentKeyDown },
				view({ intents: { selectConversation, retry } }),
			),
		);
		filterBy("A real subject");
		const search = filterInput();
		search.focus();
		const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
		fireEvent(search, event);

		expect(event.defaultPrevented).toBe(false);
		expect(parentKeyDown).toHaveBeenCalledTimes(1);
		expect(search.value).toBe("A real subject");
		expect(document.activeElement).toBe(search);
		expect(rows()).toHaveLength(1);
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it("shows a no-match reset and restores selected and unread rows when cleared", () => {
		const selectConversation = vi.fn();
		const retry = vi.fn();
		render(
			view({
				data: {
					status: "ready",
					items: [email({ subject: text("Planning") }), chat({ name: text("Support Group") })],
				},
				selectedConversationId: id(2),
				intents: { selectConversation, retry },
			}),
		);
		const initialRow = screen.getByText("Planning", { exact: true }).closest("button");
		if (initialRow === null) throw new Error("Expected the initial conversation row");
		initialRow.focus();
		expect(document.activeElement).toBe(initialRow);
		filterInput().focus();
		filterBy("no matching loaded title");
		expect(document.activeElement).toBe(filterInput());
		expect(
			screen.getByText("No loaded conversations match this filter.", { exact: true }),
		).toBeDefined();
		expect(screen.queryByRole("list", { name: "Conversations" })).toBeNull();
		expect(screen.queryByText("No conversations", { exact: true })).toBeNull();
		const clear = screen.getByRole("button", { name: "Clear filter" });
		expect(clear.getAttribute("type")).toBe("button");
		clear.focus();
		expect(document.activeElement).toBe(clear);
		fireEvent.click(clear);
		expect(filterInput().value).toBe("");
		expect(document.activeElement).toBe(filterInput());
		expect(rows()).toHaveLength(2);
		const planning = screen.getByText("Planning", { exact: true }).closest("button");
		const support = screen.getByText("Support Group", { exact: true }).closest("button");
		if (planning === null || support === null)
			throw new Error("Expected restored conversation rows");
		expect(planning.getAttribute("aria-current")).toBeNull();
		expect(support.getAttribute("aria-current")).toBe("true");
		expect(within(planning).getByText("Unread", { exact: true })).toBeDefined();
		expect(within(support).getByText("Read", { exact: true })).toBeDefined();
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it("navigates matching canonical rows without selecting hidden rows or changing unread markers", () => {
		const selectConversation = vi.fn();
		render(
			view({
				data: {
					status: "ready",
					items: [
						email({ subject: text("Other first") }),
						email({ id: id(2), subject: text("Keep first") }),
						email({ id: id(3), subject: text("Other second") }),
						email({ id: id(4), subject: text("Keep middle"), read: true }),
						chat({ id: id(5), name: text("Keep last"), read: false }),
					],
				},
				selectedConversationId: id(4),
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		filterBy("KEEP");
		const matching = rows();
		expect(matching).toHaveLength(3);
		const [first, middle, last] = matching;
		if (!first || !middle || !last) throw new Error("Expected all matching conversation controls");
		expect(matching.map((row) => row.closest("li")?.getAttribute("aria-posinset"))).toEqual([
			"1",
			"2",
			"3",
		]);
		expect(matching.every((row) => row.closest("li")?.getAttribute("aria-setsize") === "3")).toBe(
			true,
		);
		expect(middle.getAttribute("aria-current")).toBe("true");
		expect(within(first).getByText("Unread", { exact: true })).toBeDefined();
		expect(within(middle).getByText("Read", { exact: true })).toBeDefined();
		expect(within(last).getByText("Unread", { exact: true })).toBeDefined();
		first.focus();
		fireEvent.keyDown(first, { key: "ArrowDown" });
		expect(document.activeElement).toBe(middle);
		fireEvent.keyDown(middle, { key: "End" });
		expect(document.activeElement).toBe(last);
		fireEvent.keyDown(last, { key: "ArrowUp" });
		expect(document.activeElement).toBe(middle);
		fireEvent.keyDown(middle, { key: "Home" });
		expect(document.activeElement).toBe(first);
		expect(selectConversation).not.toHaveBeenCalled();
		for (const key of ["Enter", " "]) {
			const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
			fireEvent(first, event);
			expect(event.defaultPrevented).toBe(false);
			fireEvent.click(first, { detail: 0 });
		}
		expect(selectConversation.mock.calls).toEqual([[id(2)], [id(2)]]);
	});

	it("finds a loaded match outside the rendered virtual window and restores the full list", async () => {
		const items = manyConversations();
		const selectConversation = vi.fn();
		const { container } = render(
			view({
				data: { status: "ready", items },
				selectedConversationId: id(1000),
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (viewport === null) throw new Error("Expected the virtual conversation viewport");
		fireEvent.scroll(viewport, { target: { scrollTop: 499 * 320 } });
		await screen.findByText("Conversation 500", { exact: true });
		expect(screen.queryByText("Conversation 1000", { exact: true })).toBeNull();
		filterBy("Conversation 1000");
		const match = (await screen.findByText("Conversation 1000", { exact: true })).closest("button");
		if (match === null) throw new Error("Expected the loaded matching conversation control");
		expect(match.getAttribute("aria-current")).toBe("true");
		expect(match.closest("li")?.getAttribute("aria-posinset")).toBe("1");
		expect(match.closest("li")?.getAttribute("aria-setsize")).toBe("1");
		expect(within(match).getByText("Unread", { exact: true })).toBeDefined();
		fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
		expect(filterInput().value).toBe("");
		await waitFor(() => {
			const restored = within(screen.getByRole("list", { name: "Conversations" })).getAllByRole(
				"listitem",
			);
			expect(restored.length).toBeGreaterThan(0);
			expect(restored.every((row) => row.getAttribute("aria-setsize") === "1000")).toBe(true);
		});
		expect(items).toHaveLength(1000);
		expect(selectConversation).not.toHaveBeenCalled();
	});

	it("starts a filtered list at its top, whatever was on screen before", () => {
		const items = Array.from({ length: 10 }, (_, index) =>
			email({ id: id(10 - index), subject: text(index < 6 ? "New subject" : "Old subject") }),
		);
		const { container } = render(view({ data: { status: "ready", items } }));
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (viewport === null) throw new Error("Expected the virtual conversation viewport");
		fireEvent.scroll(viewport, { target: { scrollTop: 8 * 320 } });
		filterBy("old");
		expect(rows()).toHaveLength(4);
		expect(viewport.scrollTop).toBe(0);
	});

	it("reapplies the current filter to refreshed loaded data and distinguishes a genuinely empty inbox", () => {
		const selectConversation = vi.fn();
		const retry = vi.fn();
		const intents = { selectConversation, retry };
		const result = render(
			view({
				data: { status: "ready", items: [email({ subject: text("Release note") })] },
				intents,
			}),
		);
		filterBy("ReLeAsE");
		expect(screen.getByText("Release note", { exact: true })).toBeDefined();
		result.rerender(
			view({
				data: {
					status: "ready",
					items: [
						chat({ name: text("Release room") }),
						email({ id: id(3), subject: text("Other") }),
					],
				},
				intents,
			}),
		);
		expect(filterInput().value).toBe("ReLeAsE");
		expect(screen.queryByText("Release note", { exact: true })).toBeNull();
		expect(screen.getByText("Release room", { exact: true })).toBeDefined();
		expect(screen.queryByText("Other", { exact: true })).toBeNull();
		expect(rows()).toHaveLength(1);
		const search = filterInput();
		search.focus();
		expect(document.activeElement).toBe(search);
		result.rerender(view({ data: { status: "ready", items: [] }, intents }));
		expect(filterInput()).toBe(search);
		expect(document.activeElement).toBe(search);
		expect(search.value).toBe("ReLeAsE");
		expect(screen.getByText("No conversations", { exact: true })).toBeDefined();
		expect(
			screen.queryByText("No loaded conversations match this filter.", { exact: true }),
		).toBeNull();
		const clear = screen.getByRole("button", { name: "Clear filter" });
		clear.focus();
		expect(document.activeElement).toBe(clear);
		fireEvent.click(clear);
		expect(filterInput().value).toBe("");
		expect(document.activeElement).toBe(filterInput());
		expect(screen.getByText("No conversations", { exact: true })).toBeDefined();
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it("keeps Clear focused when a previously focused row disappears during refresh", () => {
		const selectConversation = vi.fn();
		const retry = vi.fn();
		const intents = { selectConversation, retry };
		const first = email({ subject: text("Shared first") });
		const remaining = chat({ name: text("Shared next") });
		const result = render(view({ data: { status: "ready", items: [first, remaining] }, intents }));
		filterBy("Shared");
		const firstControl = screen.getByText("Shared first", { exact: true }).closest("button");
		if (firstControl === null) throw new Error("Expected the first matching row control");
		firstControl.focus();
		expect(document.activeElement).toBe(firstControl);
		const clear = screen.getByRole("button", { name: "Clear filter" });
		clear.focus();
		expect(document.activeElement).toBe(clear);
		result.rerender(view({ data: { status: "ready", items: [remaining] }, intents }));
		expect(firstControl.isConnected).toBe(false);
		expect(screen.getByRole("button", { name: "Clear filter" })).toBe(clear);
		expect(document.activeElement).toBe(clear);
		fireEvent.click(clear);
		expect(filterInput().value).toBe("");
		expect(document.activeElement).toBe(filterInput());
		expect(screen.getByText("Shared next", { exact: true })).toBeDefined();
		expect(selectConversation).not.toHaveBeenCalled();
		expect(retry).not.toHaveBeenCalled();
	});

	it.each([
		["search", "loading"],
		["search", "error"],
		["clear", "loading"],
		["clear", "error"],
	] as const)(
		"returns %s focus to the inbox when ready data becomes %s",
		async (control, status) => {
			const selectConversation = vi.fn();
			const retry = vi.fn();
			const intents = { selectConversation, retry };
			const result = render(
				view({ data: { status: "ready", items: [email({ subject: text("Roadmap") })] }, intents }),
			);
			filterBy("Roadmap");
			const inbox = screen.getByRole("region", { name: "Inbox" });
			expect(inbox.getAttribute("tabindex")).toBe("-1");
			const focusedControl =
				control === "search" ? filterInput() : screen.getByRole("button", { name: "Clear filter" });
			focusedControl.focus();
			expect(document.activeElement).toBe(focusedControl);
			result.rerender(view({ data: { status }, intents }));
			expect(focusedControl.isConnected).toBe(false);
			expect(screen.queryByRole("searchbox", { name: "Filter loaded conversations" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Clear filter" })).toBeNull();
			expect(screen.getByRole("region", { name: "Inbox" })).toBe(inbox);
			await waitFor(() => expect(document.activeElement).toBe(inbox));
			expect(screen.getByRole(status === "loading" ? "status" : "alert").textContent).toBe(
				status === "loading" ? "Loading conversations" : "Conversations unavailable",
			);
			expect(selectConversation).not.toHaveBeenCalled();
			expect(retry).not.toHaveBeenCalled();
		},
	);

	it.each(["malformed", "duplicate"] as const)(
		"refuses %s loaded entities even when the filter would hide them",
		(kind) => {
			const selectConversation = vi.fn();
			const valid = email({ subject: text("Roadmap") });
			const intents = { selectConversation, retry: vi.fn() };
			const result = render(view({ data: { status: "ready", items: [valid] }, intents }));
			filterBy("Roadmap");
			expect(screen.getByText("Roadmap", { exact: true })).toBeDefined();
			const invalid =
				kind === "duplicate"
					? email({ subject: text("Hidden duplicate") })
					: ({
							...email({ id: id(3) }),
							subject: { untrusted: true, text: 1 },
						} as unknown as Conversation);
			result.rerender(view({ data: { status: "ready", items: [valid, invalid] }, intents }));
			expect(screen.getByRole("alert").textContent).toBe("Conversations unavailable");
			expect(screen.queryByRole("list", { name: "Conversations" })).toBeNull();
			expect(selectConversation).not.toHaveBeenCalled();
			expect(intents.retry).not.toHaveBeenCalled();
		},
	);
});

describe("virtual conversation presentation", () => {
	it("renders the actual changing virtual window with stable IDs and no inline styles", async () => {
		const items = manyConversations();
		const selectConversation = vi.fn();
		const { container } = render(
			view({
				data: { status: "ready", items },
				selectedConversationId: id(500),
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		const list = screen.getByRole("list", { name: "Conversations" });
		expect(within(list).getAllByRole("listitem").length).toBeLessThan(20);
		expect(screen.queryByText("Conversation 500", { exact: true })).toBeNull();
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (viewport === null) throw new Error("DYTEST missing real scroll viewport");
		fireEvent.scroll(viewport, { target: { scrollTop: 499 * 320 } });
		const label = await screen.findByText("Conversation 500", { exact: true });
		const selected = label.closest("button");
		if (selected === null) throw new Error("DYTEST missing canonical row control");
		expect(selected.getAttribute("aria-current")).toBe("true");
		expect(selected.closest("li")?.getAttribute("aria-posinset")).toBe("500");
		expect(selected.closest("li")?.getAttribute("aria-setsize")).toBe("1000");
		expect(screen.queryByText("Conversation 1", { exact: true })).toBeNull();
		fireEvent.click(selected);
		expect(selectConversation).toHaveBeenCalledExactlyOnceWith(id(500));
		expect(within(list).getAllByRole("listitem").length).toBeLessThan(20);
		expect(container.querySelector("[style]")).toBeNull();
		const gaps = [...container.querySelectorAll(".inbox-panel__gap")];
		expect(gaps.length).toBeGreaterThan(0);
		for (const gap of gaps) {
			const spacer = gap.querySelector("svg");
			expect(spacer).not.toBeNull();
			const height = Number(spacer?.getAttribute("height"));
			expect(height).toBeGreaterThan(0);
			expect(height % 320).toBe(0);
			expect(height).toBeLessThanOrEqual(1000 * 320);
			expect(gap.getAttribute("aria-hidden")).toBe("true");
		}
	});

	it("pins current focus while scrolling and commits End/Home/Arrow focus across virtual rows", async () => {
		const selectConversation = vi.fn();
		const { container } = render(
			view({
				data: { status: "ready", items: manyConversations() },
				intents: { selectConversation, retry: vi.fn() },
			}),
		);
		const first = screen.getByText("Conversation 1", { exact: true }).closest("button");
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (first === null || viewport === null) throw new Error("DYTEST missing focus controls");
		first.focus();
		fireEvent.scroll(viewport, { target: { scrollTop: 499 * 320 } });
		await screen.findByText("Conversation 500", { exact: true });
		expect(first.isConnected).toBe(true);
		expect(document.activeElement).toBe(first);
		const beforeEnd = viewport.scrollTop;
		expect(beforeEnd).toBe(499 * 320);
		fireEvent.keyDown(first, { key: "End" });
		const last = (await screen.findByText("Conversation 1000", { exact: true })).closest("button");
		await waitFor(() => expect(document.activeElement).toBe(last));
		expect(viewport.scrollTop).toBeGreaterThan(beforeEnd);
		if (last === null) throw new Error("DYTEST missing last focus control");
		fireEvent.keyDown(last, { key: "Home" });
		const home = (await screen.findByText("Conversation 1", { exact: true })).closest("button");
		if (home === null) throw new Error("DYTEST missing home focus control");
		await waitFor(() => expect(document.activeElement).toBe(home));
		expect(viewport.scrollTop).toBe(0);
		fireEvent.keyDown(home, { key: "ArrowDown" });
		const second = (await screen.findByText("Conversation 2", { exact: true })).closest("button");
		await waitFor(() => expect(document.activeElement).toBe(second));
		expect(selectConversation).not.toHaveBeenCalled();
		expect(container.querySelector("[style]")).toBeNull();
	});

	it("preserves focused identity across reordering and restores a local focus stop when rows disappear", async () => {
		const items = manyConversations();
		const result = render(
			view({ data: { status: "ready", items }, selectedConversationId: id(1) }),
		);
		const first = screen.getByText("Conversation 1", { exact: true }).closest("button");
		if (first === null) throw new Error("DYTEST missing first focus control");
		first.focus();
		result.rerender(
			view({
				data: { status: "ready", items: [...items].reverse() },
				selectedConversationId: id(1),
			}),
		);
		await waitFor(() => expect(document.activeElement).toBe(first));
		expect(first.isConnected).toBe(true);
		expect(first.closest("li")?.getAttribute("aria-posinset")).toBe("1000");
		expect(first.getAttribute("aria-current")).toBe("true");
		result.rerender(view({ data: { status: "ready", items: [] } }));
		expect(screen.getByText("No conversations")).toBeDefined();
		expect(document.activeElement).toBe(screen.getByRole("region", { name: "Inbox" }));
	});

	const row = (value: number, lastMessageAt = value) =>
		email({ id: id(value), subject: text(`Conversation ${value}`), lastMessageAt });
	const list = (...items: ReturnType<typeof row>[]) =>
		view({ data: { status: "ready", items }, selectedConversationId: null });
	const tenRows = (first = 10) => Array.from({ length: 10 }, (_, index) => row(first - index));
	function scrollable(items: ReturnType<typeof row>[]) {
		const { container, rerender } = render(list(...items));
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (viewport === null) throw new Error("DYTEST missing scroll viewport");
		return { viewport, rerender };
	}

	it("leaves the rows on screen in place when others come, move or go above them", () => {
		const { viewport, rerender } = scrollable([row(5), row(4), row(3), row(2), row(1)]);

		// At the top new mail comes into view.
		rerender(list(row(6), row(5), row(4), row(3), row(2), row(1)));
		expect(viewport.scrollTop).toBe(0);

		// Rows 4 and 3 are on screen now.
		fireEvent.scroll(viewport, { target: { scrollTop: 2 * 320 + 100 } });
		rerender(list(row(8), row(7), row(6), row(5), row(4), row(3), row(2), row(1)));
		expect(viewport.scrollTop).toBe(4 * 320 + 100);
		// Row 1 moves from below to the top.
		rerender(list(row(1, 9), row(8), row(7), row(6), row(5), row(4), row(3), row(2)));
		expect(viewport.scrollTop).toBe(5 * 320 + 100);
		// The first row on screen moves to the top itself, so the next one is what stays.
		rerender(list(row(4, 10), row(1, 9), row(8), row(7), row(6), row(5), row(3), row(2)));
		expect(viewport.scrollTop).toBe(5 * 320 + 100);
		rerender(list(row(8), row(5), row(3), row(2)));
		expect(viewport.scrollTop).toBe(320 + 100);
		// Nothing on screen is known anymore, so only the end of the list limits the position.
		rerender(list(row(20), row(19), row(18)));
		expect(viewport.scrollTop).toBe(320);
	});

	it.each([
		["the end", 8 * 320, [9], 7 * 320],
		["the end", 8 * 320, [10, 9, 8], 5 * 320],
		["just before the end", 7 * 320 + 160, [9], 6 * 320 + 160],
		["the end", 8 * 320, [1], 7 * 320],
	])("moves nothing on screen at %s (%d) when rows %j go away", (_name, from, gone, to) => {
		const { viewport, rerender } = scrollable(tenRows());
		fireEvent.scroll(viewport, { target: { scrollTop: from } });
		expect(viewport.scrollTop).toBe(from);
		rerender(list(...tenRows().filter(({ id: rowId }) => !gone.includes(Number(rowId)))));
		expect(viewport.scrollTop).toBe(to);
	});

	it("counts from where the keyboard has scrolled, before any scroll event", () => {
		const { viewport, rerender } = scrollable(tenRows());
		const first = screen.getByText("Conversation 10", { exact: true }).closest("button");
		if (first === null) throw new Error("DYTEST missing first row control");
		first.focus();
		fireEvent.keyDown(first, { key: "End" });
		expect(viewport.scrollTop).toBe(8 * 320);
		rerender(list(row(11), ...tenRows()));
		expect(viewport.scrollTop).toBe(9 * 320);
	});

	it("stays where it was while it is hidden, also right after it was scrolled", async () => {
		const { viewport, rerender } = scrollable(tenRows());
		fireEvent.scroll(viewport, { target: { scrollTop: 5 * 320 + 100 } });
		expect(screen.queryByText("Conversation 5", { exact: true })).not.toBeNull();
		Object.defineProperties(viewport, {
			clientHeight: { configurable: true, value: 0 },
			scrollTop: { configurable: true, get: () => 0, set: () => {} },
		});
		// The list reads its place once more, a moment after it was scrolled.
		await act(() => new Promise<void>((done) => setTimeout(done, 200)));
		expect(screen.queryByText("Conversation 5", { exact: true })).not.toBeNull();
		rerender(list(row(11), ...tenRows()));
		Reflect.deleteProperty(viewport, "clientHeight");
		Reflect.deleteProperty(viewport, "scrollTop");
		rerender(list(row(12), row(11), ...tenRows()));
		expect(viewport.scrollTop).toBe(7 * 320 + 100);
	});

	it("comes back to the rows that were on screen when it left, wherever they are now", () => {
		const place = createListPlace();
		/** Shows the list, tells where it begins, scrolls it and takes it off the screen. */
		function visit(items: ReturnType<typeof row>[], to: number): number {
			const { container, unmount } = render(view({ data: { status: "ready", items }, place }));
			const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
			if (viewport === null) throw new Error("DYTEST missing scroll viewport");
			const start = viewport.scrollTop;
			const top = Number(items[Math.floor(start / 320)]?.id);
			expect(screen.getByText(`Conversation ${top}`, { exact: true })).toBeDefined();
			fireEvent.scroll(viewport, { target: { scrollTop: to } });
			unmount();
			return start;
		}
		expect(visit(tenRows(), 4 * 320 + 100)).toBe(0);
		expect(visit(tenRows(), 4 * 320 + 100)).toBe(4 * 320 + 100);
		// Two conversations came meanwhile.
		expect(visit([row(12), row(11), ...tenRows()], 0)).toBe(6 * 320 + 100);
		// It was left at the top, where new mail comes into view.
		expect(visit([row(13), row(12), row(11), ...tenRows()], 5 * 320)).toBe(0);
		// None of its rows is there any more, as in another account.
		expect(visit(tenRows(40), 0)).toBe(0);
	});

	it("keeps a larger canonical collection available without truncation or an invented row cap", async () => {
		const { container } = render(
			view({ data: { status: "ready", items: manyConversations(1500) } }),
		);
		const list = screen.getByRole("list", { name: "Conversations" });
		const viewport = container.querySelector<HTMLDivElement>(".inbox-panel__viewport");
		if (viewport === null) throw new Error("DYTEST missing scroll viewport");
		fireEvent.scroll(viewport, { target: { scrollTop: 1499 * 320 } });
		const last = await screen.findByText("Conversation 1500", { exact: true });
		expect(last.closest("li")?.getAttribute("aria-posinset")).toBe("1500");
		expect(last.closest("li")?.getAttribute("aria-setsize")).toBe("1500");
		expect(within(list).getAllByRole("listitem").length).toBeLessThan(20);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(container.querySelector("[style]")).toBeNull();
	});
});
