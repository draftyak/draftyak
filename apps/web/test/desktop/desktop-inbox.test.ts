import { createApiClient } from "@draftyak/client";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createConversationController } from "../../src/conversation/conversation-controller.ts";
import type { DesktopCall, DesktopReply } from "../../src/desktop/desktop-bridge.ts";
import { createDesktopPlatform, DESKTOP_API_ORIGIN } from "../../src/desktop/desktop-platform.ts";
import { createConversationsController } from "../../src/inbox/conversations-controller.ts";
import { InboxView } from "../../src/inbox/InboxView.tsx";
import {
	conversation,
	cursor,
	type FakeBridge,
	fakeBridge,
	id,
	inboxMailbox,
	message,
	messageBody,
	reply,
} from "./desktop-fixtures.ts";

vi.hoisted(() => {
	// jsdom has its own EventTarget, but the abort signals are Node's, and the client joins the two.
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	// It has no layout either, and a list shows only the rows that fit into its viewport.
	const shown = (element: Element) => element.classList.contains("inbox-panel__viewport");
	Object.defineProperties(HTMLElement.prototype, {
		clientHeight: {
			get(this: HTMLElement) {
				return shown(this) ? 640 : 0;
			},
		},
		getBoundingClientRect: {
			value(this: HTMLElement) {
				return DOMRect.fromRect(shown(this) ? { width: 800, height: 640 } : {});
			},
		},
		scrollTo: { value: () => {} },
	});
});

const closings: (() => Promise<void>)[] = [];
afterEach(async () => {
	cleanup();
	for (const close of closings.splice(0)) await close();
	vi.restoreAllMocks();
});

/** The inbox of the browser, with the native side as its only source. */
function openInbox(answer: (call: DesktopCall) => DesktopReply): FakeBridge {
	const bridge = fakeBridge(answer);
	const platform = createDesktopPlatform(bridge);
	const client = createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
	const conversations = createConversationsController(client);
	const open = createConversationController(client);
	closings.push(async () => {
		await Promise.all([conversations.close(), open.close()]);
		await platform.close();
	});
	render(
		createElement(InboxView, {
			accounts: { status: "ready", items: [inboxMailbox] },
			selectedAccountId: inboxMailbox.id,
			onSelectAccount: () => {},
			conversations,
			conversation: open,
		}),
	);
	return bridge;
}
const listed = (): string[] =>
	within(screen.getByRole("list", { name: "Conversations" }))
		.getAllByRole("button")
		.map((row) => row.querySelector("strong")?.textContent ?? "");
const showMore = (): void => {
	fireEvent.click(screen.getByRole("button", { name: "Show more conversations" }));
};

it("shows the conversations, the messages and a body that the native side reads", async () => {
	const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("DYTEST network"));
	const bridge = openInbox(({ operation, id: of, before }) => {
		if (operation === "pageConversations")
			return reply(
				before === null
					? {
							accountId: of,
							conversations: [conversation(22), conversation(21)],
							nextBefore: cursor(21),
						}
					: { accountId: of, conversations: [conversation(20)], nextBefore: null },
			);
		if (operation === "pageMessages")
			return reply({ conversationId: of, messages: [message(30, 20)], nextBefore: null });
		return reply(messageBody(30, 20));
	});
	await screen.findByText("DYTEST subject 22");
	expect(listed()).toEqual(["DYTEST subject 22", "DYTEST subject 21"]);
	showMore();
	fireEvent.click(await screen.findByText("DYTEST subject 20"));
	expect(await screen.findByText("DYTEST body 30")).toBeDefined();
	expect(listed()).toEqual(["DYTEST subject 22", "DYTEST subject 21", "DYTEST subject 20"]);
	expect(screen.queryByRole("alert")).toBeNull();
	expect(bridge.calls.map(({ call }) => call)).toEqual([
		{ operation: "pageConversations", id: inboxMailbox.id, before: null, body: null },
		{ operation: "pageConversations", id: inboxMailbox.id, before: cursor(21), body: null },
		{ operation: "pageMessages", id: id(20), before: null, body: null },
		{ operation: "getMessageBody", id: id(30), before: null, body: null },
	]);
	expect(network).not.toHaveBeenCalled();
});

it("shows no further mail once the hub refuses the device between two pages", async () => {
	const bridge = openInbox(({ before }) =>
		before === null
			? reply({
					accountId: inboxMailbox.id,
					conversations: [conversation(22)],
					nextBefore: cursor(22),
				})
			: reply({ code: "FORBIDDEN" }, 403),
	);
	await screen.findByText("DYTEST subject 22");
	showMore();
	expect(await screen.findByText("More conversations couldn't be loaded.")).toBeDefined();
	expect(listed()).toEqual(["DYTEST subject 22"]);
	expect(bridge.calls).toHaveLength(2);
});
