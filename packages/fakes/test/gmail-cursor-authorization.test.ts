import { describe, expect, it } from "vitest";
import { manualClock } from "../src/faults.ts";
import { createGmailFake, GMAIL_READONLY_SCOPE } from "../src/gmail.ts";

const START = 1_000;
const GRANT_LIFETIME = 1_000;
const TOKEN = "DYTEST-cursor-read";
const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const endpoints = ["messages", "threads"] as const;
type Endpoint = (typeof endpoints)[number];

function fixture(endpoint: Endpoint) {
	const clock = manualClock(START);
	let scopes: readonly string[] = [GMAIL_READONLY_SCOPE];
	const fake = createGmailFake({
		clock,
		accessGrant: (token) =>
			token === TOKEN ? { scopes, expiresAt: START + GRANT_LIFETIME } : undefined,
		messages: [1, 2].map((n) => ({
			id: `m${n}`,
			threadId: `t${n}`,
			raw: Buffer.from(
				`From: DYTEST Owner <owner@draftyak.example>\r\nTo: DYTEST Peer <peer@draftyak.example>\r\nSubject: DYTEST cursor authorization\r\nMessage-ID: <m${n}@draftyak.example>\r\nDate: Mon, 19 Oct 2026 08:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nDYTEST message ${n}\r\n`,
			),
		})),
	});
	return {
		clock,
		setScopes: (value: readonly string[]) => {
			scopes = value;
		},
		list: (cursor?: string) =>
			fake.fetch(
				`/gmail/v1/users/me/${endpoint}?maxResults=1${
					cursor === undefined ? "" : `&pageToken=${encodeURIComponent(cursor)}`
				}`,
				{ headers: { authorization: `Bearer ${TOKEN}` } },
			),
	};
}

async function firstCursor(current: ReturnType<typeof fixture>, endpoint: Endpoint) {
	const response = await current.list();
	expect(response.status).toBe(200);
	const page = (await response.json()) as Record<string, unknown>;
	expect(page).toMatchObject({
		[endpoint]: endpoint === "messages" ? [{ id: "m1", threadId: "t1" }] : [{ id: "t1" }],
		resultSizeEstimate: 2,
	});
	const cursor = page.nextPageToken;
	expect(cursor).toEqual(expect.any(String));
	if (typeof cursor !== "string" || cursor.length === 0)
		throw new Error("The first page must provide a continuation token");
	await expectContinuation(current, endpoint, cursor);
	return cursor;
}

async function expectContinuation(
	current: ReturnType<typeof fixture>,
	endpoint: Endpoint,
	cursor: string,
) {
	const response = await current.list(cursor);
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		[endpoint]: endpoint === "messages" ? [{ id: "m2", threadId: "t2" }] : [{ id: "t2" }],
		resultSizeEstimate: 2,
	});
}

describe("Gmail cursor authorization", () => {
	it.each(endpoints)("rejects %s cursor replay when its read grant expires", async (endpoint) => {
		const current = fixture(endpoint);
		const cursor = await firstCursor(current, endpoint);
		current.clock.advance(GRANT_LIFETIME);
		expect((await current.list()).status).toBe(401);
		expect((await current.list(cursor)).status).toBe(401);
	});

	it.each(endpoints)("rechecks read scope before replaying a %s cursor", async (endpoint) => {
		const current = fixture(endpoint);
		const cursor = await firstCursor(current, endpoint);
		current.setScopes([SEND_SCOPE]);
		expect((await current.list()).status).toBe(403);
		expect((await current.list(cursor)).status).toBe(403);
		current.setScopes([GMAIL_READONLY_SCOPE]);
		await expectContinuation(current, endpoint, cursor);
	});
});
