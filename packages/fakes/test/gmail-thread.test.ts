import { gmailThreadSeeds } from "@draftyak/fakes/gmail-thread";
import { assert, describe, expect, it } from "vitest";
import { MAX_GMAIL_MESSAGES } from "../src/gmail/wire.ts";
import { createGmailFake, type GmailMessageSeed } from "../src/gmail.ts";

function raw(seed: GmailMessageSeed): string {
	return Buffer.from(seed.raw).toString("utf8");
}

describe("gmailThreadSeeds", () => {
	it("seeds two distinct conversations into one fake mailbox", () => {
		const first = gmailThreadSeeds(1, 3);
		const second = gmailThreadSeeds(2, 2);
		const fake = createGmailFake({ messages: [...first, ...second], accessGrant: () => undefined });
		const [root, ...replies] = first;
		const [secondRoot] = second;
		assert.isDefined(root);
		assert.isDefined(secondRoot);
		expect(raw(root)).not.toContain("In-Reply-To:");
		expect(raw(root)).toContain(`Message-ID: <${root.id}@mail.example>\r\n`);
		for (const reply of replies) {
			const stored = fake.message(reply.id);
			expect(stored.threadId).toBe(root.threadId);
			expect(raw(stored)).toContain(`In-Reply-To: <${root.id}@mail.example>\r\n`);
			expect(raw(stored)).toContain(`References: <${root.id}@mail.example>\r\n`);
			expect(raw(stored)).toContain(`Date: ${new Date(stored.internalDate).toUTCString()}\r\n`);
		}
		expect(first.map((seed) => seed.internalDate)).toEqual([
			Date.UTC(2025, 0, 1),
			Date.UTC(2025, 0, 1, 0, 1),
			Date.UTC(2025, 0, 1, 0, 2),
		]);
		expect(fake.message(secondRoot.id).threadId).not.toBe(root.threadId);
	});

	it("reproduces wire bytes independently on each call", () => {
		const [first] = gmailThreadSeeds(2, 1);
		const [second] = gmailThreadSeeds(2, 1);
		assert.isDefined(first);
		assert.isDefined(second);
		expect(first).toEqual(second);
		first.raw.fill(0);
		expect(raw(second)).toContain("Subject: DYTEST conversation 2\r\n");
	});

	it("supports the fake's mailbox limit", () => {
		const seeds = gmailThreadSeeds(Number.MAX_SAFE_INTEGER, MAX_GMAIL_MESSAGES);
		expect(new Set(seeds.map((message) => message.id)).size).toBe(MAX_GMAIL_MESSAGES);
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
		"rejects invalid thread number %s",
		(value) => expect(() => gmailThreadSeeds(value, 1)).toThrow(RangeError),
	);

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_GMAIL_MESSAGES + 1])(
		"rejects invalid message count %s",
		(value) => expect(() => gmailThreadSeeds(1, value)).toThrow(RangeError),
	);
});
