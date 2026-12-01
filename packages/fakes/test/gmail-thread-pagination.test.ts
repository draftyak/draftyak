import { assert, describe, expect, it } from "vitest";
import { manualClock } from "../src/faults.ts";
import { createGmailFake, GMAIL_READONLY_SCOPE, type GmailFake } from "../src/gmail.ts";

function message(id: string, threadId: string, labelIds: string[]) {
	return { id, threadId, labelIds, raw: Buffer.from("Subject: DYTEST thread\r\n\r\nDYTEST body") };
}

const seeds = [
	message("shared-read", "shared", ["INBOX"]),
	message("shared-new", "shared", ["INBOX", "UNREAD"]),
	message("shared-newer", "shared", ["INBOX", "UNREAD"]),
	message("other-new", "other", ["INBOX", "UNREAD"]),
	message("read-only", "read", ["INBOX"]),
	message("archived-new", "archived", ["UNREAD"]),
];

function mailbox(): GmailFake {
	return createGmailFake({
		messages: seeds,
		clock: manualClock(1_000),
		accessGrant: () => ({ scopes: [GMAIL_READONLY_SCOPE], expiresAt: 2_000 }),
	});
}

async function page(fake: GmailFake, maxResults: number, token?: string) {
	const query = new URLSearchParams({
		labelIds: "INBOX",
		q: "is:unread",
		maxResults: String(maxResults),
	});
	if (token !== undefined) query.set("pageToken", token);
	const response = await fake.fetch(`/gmail/v1/users/me/threads?${query}`, {
		headers: { authorization: "Bearer DYTEST-read" },
	});
	expect(response.status).toBe(200);
	return (await response.json()) as {
		threads: { id: string }[];
		resultSizeEstimate: number;
		nextPageToken?: string;
	};
}

describe("filtered Gmail thread pagination", () => {
	it("counts a conversation once when any of its messages matches all filters", async () => {
		const result = await page(mailbox(), 2);
		expect(result.threads.map((thread) => thread.id).sort()).toEqual(["other", "shared"]);
		expect(result.resultSizeEstimate).toBe(2);
		expect(result.nextPageToken).toBeUndefined();
	});

	it("retains the thread snapshot on continuation and observes membership changes on a fresh list", async () => {
		const fake = mailbox();
		const first = await page(fake, 1);
		expect(first.resultSizeEstimate).toBe(2);
		expect(first.threads).toHaveLength(1);
		const firstId = first.threads[0]?.id;
		assert.isDefined(firstId);
		const remainingId = firstId === "shared" ? "other" : "shared";
		assert.isString(first.nextPageToken);

		for (const seed of seeds) {
			if (seed.threadId === remainingId) fake.deleteMessage(seed.id);
		}
		fake.addMessage(message("later-new", "later", ["INBOX", "UNREAD"]));

		const continuation = await page(fake, 1, first.nextPageToken);
		expect(continuation).toEqual({ threads: [{ id: remainingId }], resultSizeEstimate: 2 });
		expect(await page(fake, 1, first.nextPageToken)).toEqual(continuation);
		const fresh = await page(fake, 2);
		expect(fresh.threads.map((thread) => thread.id).sort()).toEqual([firstId, "later"].sort());
		expect(fresh.resultSizeEstimate).toBe(2);
		expect(fresh.nextPageToken).toBeUndefined();
	});
});
