import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClientError, createApiClient } from "@draftyak/client";

type Client = ReturnType<typeof createApiClient>;
const origin = "https://dytest-hub.example.invalid";
const id = (value: number): string => String(value).padStart(26, "0");
const accountId = id(100);
const conversationId = id(200);
const messageId = id(300);

function conversation(sequence: number, lastMessageAt: number | null, account = accountId) {
	return {
		channel: "email",
		id: id(sequence),
		accountId: account,
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: true,
		lastMessageAt,
		threadId: "DYTEST-thread",
		subject: { untrusted: true, text: "DYTEST subject" },
		labelIds: ["INBOX"],
	};
}
const conversations = (rows: readonly object[], nextBefore: string | null = null) => ({
	accountId,
	conversations: rows,
	nextBefore,
});

function message(sequence: number, sentAt: number, inConversation = conversationId) {
	return {
		channel: "email",
		id: id(sequence),
		accountId,
		conversationId: inConversation,
		direction: "inbound",
		sentAt,
		provenance: { via: "plugin", sourceId: id(400), receivedAt: 1 },
		providerRef: { messageId: "DYTEST-message", threadId: "DYTEST-thread" },
		from: [],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: { untrusted: true, text: "DYTEST subject" },
		snippet: { untrusted: true, text: "DYTEST text" },
		labelIds: ["INBOX"],
		attachments: [],
		dmarc: "none",
	};
}
const messages = (rows: readonly object[], nextBefore: string | null = null) => ({
	conversationId,
	messages: rows,
	nextBefore,
});

function body(changes: object = {}) {
	return {
		messageId,
		conversationId,
		accountId,
		body: {
			text: "DYTEST text [link 1]",
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 1 },
			links: [{ index: 1, host: "example.invalid" }],
			suspectedInstructions: false,
		},
		bodyRefusal: null,
		attachments: [{ filename: null, mimeType: "text/plain", size: 1, sha256: "a".repeat(64) }],
		...changes,
	};
}

function answering(value: unknown, status = 200) {
	const urls: string[] = [];
	const transport = {
		async fetch(request: Request): Promise<Response> {
			assert.equal(request.method, "GET");
			assert.equal(request.body, null);
			urls.push(request.url);
			return new Response(JSON.stringify(value), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	};
	return { urls, client: createApiClient({ transport, baseUrl: new URL(`${origin}/`) }) };
}
async function refused(operation: Promise<unknown>, code: ApiClientError["code"]): Promise<void> {
	await assert.rejects(operation, (error: unknown) => {
		assert.ok(error instanceof ApiClientError);
		assert.equal(error.code, code);
		return true;
	});
}
const calls: readonly ((client: Client, id: string) => Promise<unknown>)[] = [
	(client, value) => client.pageConversations(value),
	(client, value) => client.pageMessages(value),
	(client, value) => client.getMessageBody(value),
];

test("asks for mail with exactly the parameters the hub reads, in its order", async () => {
	const before = `5.${id(9)}`;
	const older = conversations([conversation(8, 5), conversation(7, 4)], `4.${id(7)}`);
	const first = answering(older);
	assert.deepEqual(await first.client.pageConversations(accountId), older);
	assert.deepEqual(await first.client.pageConversations(accountId, before), older);
	assert.deepEqual(first.urls, [
		`${origin}/api/v1/conversations?accountId=${accountId}`,
		`${origin}/api/v1/conversations?accountId=${accountId}&before=${before}`,
	]);
	const page = messages([message(8, 5), message(7, 5), message(9, 4)], `4.${id(9)}`);
	const second = answering(page);
	assert.deepEqual(await second.client.pageMessages(conversationId, null), page);
	assert.deepEqual(await second.client.pageMessages(conversationId, before), page);
	assert.deepEqual(second.urls, [
		`${origin}/api/v1/conversations/${conversationId}/messages`,
		`${origin}/api/v1/conversations/${conversationId}/messages?before=${before}`,
	]);
	const third = answering(body());
	assert.deepEqual(await third.client.getMessageBody(messageId), body());
	assert.deepEqual(third.urls, [`${origin}/api/v1/messages/${messageId}/body`]);
});

test("accepts empty pages, a conversation without messages and a withheld body", async () => {
	for (const page of [
		conversations([]),
		conversations([conversation(2, 1), conversation(3, null)]),
	])
		assert.deepEqual(await answering(page).client.pageConversations(accountId), page);
	const empty = messages([]);
	assert.deepEqual(await answering(empty).client.pageMessages(conversationId), empty);
	const withheld = body({
		body: { ...body().body, text: "", links: [] },
		bodyRefusal: "STRUCTURE_LIMIT",
	});
	assert.deepEqual(await answering(withheld).client.getMessageBody(messageId), withheld);
});

test("refuses a wrong id or cursor before anything is sent", async () => {
	const fixture = answering(body());
	for (const wrong of [
		"",
		accountId.slice(1),
		`${accountId}/`,
		"../DYTEST",
		accountId.replace("1", "U"),
	])
		for (const call of calls) await refused(call(fixture.client, wrong), "CLIENT_INVALID_REQUEST");
	for (const wrong of ["", id(1), `1.${id(1)}&x=1`, `-1.${id(1)}`, `01.${id(1)}`]) {
		await refused(fixture.client.pageConversations(accountId, wrong), "CLIENT_INVALID_REQUEST");
		await refused(fixture.client.pageMessages(conversationId, wrong), "CLIENT_INVALID_REQUEST");
	}
	assert.deepEqual(fixture.urls, []);
});

test("refuses mail of another account, conversation or message", async () => {
	for (const page of [
		{ ...conversations([]), accountId: id(101) },
		{ ...conversations([conversation(1, 1, id(101))]), accountId: id(101) },
		conversations([conversation(1, 1, id(101))]),
	])
		await refused(answering(page).client.pageConversations(accountId), "CLIENT_INVALID_RESPONSE");
	for (const page of [
		{ ...messages([]), conversationId: id(201) },
		messages([message(1, 1, id(201))]),
	])
		await refused(answering(page).client.pageMessages(conversationId), "CLIENT_INVALID_RESPONSE");
	await refused(
		answering(body({ messageId: id(301) })).client.getMessageBody(messageId),
		"CLIENT_INVALID_RESPONSE",
	);
});

test("refuses a page in the wrong order or one that doesn't continue the requested page", async () => {
	const before = `5.${id(5)}`;
	for (const [older, at, sequence] of [
		[true, 4, 9],
		[true, 5, 4],
		[false, 5, 5],
		[false, 5, 6],
		[false, 6, 1],
	] as const) {
		const list = conversations([conversation(sequence, at)]);
		const thread = messages([message(sequence, at)]);
		const read = [
			answering(list).client.pageConversations(accountId, before),
			answering(thread).client.pageMessages(conversationId, before),
		];
		for (const operation of read)
			if (older) await operation;
			else await refused(operation, "CLIENT_INVALID_RESPONSE");
	}
	for (const [first, second] of [
		[1, 2],
		[2, 2],
	] as const) {
		await refused(
			answering(
				conversations([conversation(first, 1), conversation(second, 1)]),
			).client.pageConversations(accountId),
			"CLIENT_INVALID_RESPONSE",
		);
		await refused(
			answering(messages([message(first, 1), message(second, 1)])).client.pageMessages(
				conversationId,
			),
			"CLIENT_INVALID_RESPONSE",
		);
	}
});

test("refuses a next page that doesn't start at the last row", async () => {
	for (const nextBefore of [`3.${id(3)}`, `2.${id(3)}`, `1.${id(1)}`, "2", ""]) {
		await refused(
			answering(
				conversations([conversation(3, 3), conversation(2, 2)], nextBefore),
			).client.pageConversations(accountId),
			"CLIENT_INVALID_RESPONSE",
		);
		await refused(
			answering(messages([message(3, 3), message(2, 2)], nextBefore)).client.pageMessages(
				conversationId,
			),
			"CLIENT_INVALID_RESPONSE",
		);
	}
	await refused(
		answering(conversations([], `1.${id(1)}`)).client.pageConversations(accountId),
		"CLIENT_INVALID_RESPONSE",
	);
	await refused(
		answering(messages([], `1.${id(1)}`)).client.pageMessages(conversationId),
		"CLIENT_INVALID_RESPONSE",
	);
	// A conversation without messages has no time, so no cursor can name it.
	for (const nextBefore of [`0.${id(1)}`, `null.${id(1)}`])
		await refused(
			answering(conversations([conversation(1, null)], nextBefore)).client.pageConversations(
				accountId,
			),
			"CLIENT_INVALID_RESPONSE",
		);
});

test("refuses an extra or missing member at every level", async () => {
	const extra = { DYTEST_extra: true };
	const { nextBefore: _, ...unfinished } = conversations([]);
	for (const page of [
		{ ...conversations([]), ...extra },
		conversations([{ ...conversation(1, 1), ...extra }]),
		unfinished,
	])
		await refused(answering(page).client.pageConversations(accountId), "CLIENT_INVALID_RESPONSE");
	for (const page of [
		{ ...messages([]), ...extra },
		messages([{ ...message(1, 1), untrustedHtml: "<p>DYTEST</p>" }]),
	])
		await refused(answering(page).client.pageMessages(conversationId), "CLIENT_INVALID_RESPONSE");
	for (const value of [
		body(extra),
		body({ body: { ...body().body, ...extra } }),
		body({ bodyRefusal: "STRUCTURE_LIMIT" }),
	])
		await refused(answering(value).client.getMessageBody(messageId), "CLIENT_INVALID_RESPONSE");
});

test("passes on the four refusals of the hub, and a page of the hub's largest size", async () => {
	for (const call of calls)
		for (const [status, code] of [
			[400, "INVALID_REQUEST"],
			[403, "FORBIDDEN"],
			[404, "NOT_FOUND"],
			[503, "UNAVAILABLE"],
		] as const)
			await refused(call(answering({ code }, status).client, accountId), code);
	const text = "\u4e00".repeat(40_000);
	const large = body({ body: { ...body().body, text } });
	assert.deepEqual(await answering(large).client.getMessageBody(messageId), large);
});
