// @vitest-environment node
import type { ApiClient } from "@draftyak/client";
import { expect, it, vi } from "vitest";
import { findConversation } from "../../src/app/find-conversation.ts";
import { current, DRAFT } from "../composer/draft-fixtures.ts";
import { conversation, cursor, id, mailbox } from "../desktop/desktop-fixtures.ts";

type Draft = Awaited<ReturnType<ApiClient["getCurrentDraft"]>>;
type Page = Awaited<ReturnType<ApiClient["pageConversations"]>>;
const page = (numbers: readonly number[], next: number | null = null): Page => ({
	accountId: mailbox.id,
	conversations: numbers.map(conversation),
	nextBefore: next === null ? null : cursor(next),
});

/** The draft of this conversation, and one page of the account's conversations after the other. */
function hub(conversationId: string | null, answer: (count: number) => Page) {
	const { signal } = new AbortController();
	const draft = current(2, undefined, undefined, { accountId: mailbox.id, conversationId });
	const getCurrentDraft = vi.fn<ApiClient["getCurrentDraft"]>(async () => draft as Draft);
	let count = 0;
	const pageConversations = vi.fn<ApiClient["pageConversations"]>(async () => {
		count += 1;
		return answer(count);
	});
	const client = { getCurrentDraft, pageConversations };
	return { getCurrentDraft, pageConversations, found: findConversation(client, DRAFT, signal) };
}

it("reads on until it finds the conversation of the draft", async () => {
	const { getCurrentDraft, pageConversations, found } = hub(id(10), (count) =>
		count === 1 ? page([22, 21], 21) : page([20, 10], 10),
	);
	expect(await found).toEqual(conversation(10));
	expect(getCurrentDraft.mock.calls.map(([draftId]) => draftId)).toEqual([DRAFT]);
	expect(pageConversations.mock.calls.map(([accountId, before]) => [accountId, before])).toEqual([
		[mailbox.id, null],
		[mailbox.id, cursor(21)],
	]);
});

it("looks for nothing when the draft answers no conversation", async () => {
	const { pageConversations, found } = hub(null, () => page([10]));
	expect(await found).toBeNull();
	expect(pageConversations).not.toHaveBeenCalled();
});

it.each([
	["the last page", () => page([22, 21]), 1],
	["a page that names itself as the next one", () => page([22, 21], 21), 2],
	["forty pages", (count: number) => page([2000 - count], 2000 - count), 40],
])("ends without the conversation after %s", async (_name, answer, calls) => {
	const { pageConversations, found } = hub(id(10), answer);
	expect(await found).toBeNull();
	expect(pageConversations).toHaveBeenCalledTimes(calls);
});
