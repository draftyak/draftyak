import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiClientError, createApiClient } from "@draftyak/client";

const origin = "https://dytest-hub.example.invalid";
const id = (value: number): string => String(value).padStart(26, "0");
const accountId = id(100);
const seal = "0123456789abcdef".repeat(2);
const cursor = (at: number, message: number): string => `${at}.${id(message)}.${seal}`;

const conversation = (changes: object = {}) => ({
	channel: "email",
	id: id(200),
	accountId,
	workspaceId: null,
	assigneeUserId: null,
	archived: false,
	read: true,
	lastMessageAt: 9,
	threadId: "DYTEST-thread",
	subject: { untrusted: true, text: "DYTEST subject" },
	labelIds: ["INBOX"],
	...changes,
});
const place = (changes: object = {}) => ({
	field: "text",
	before: "a ",
	match: "needle",
	after: " here",
	untrusted: true,
	...changes,
});
const hit = (message: number, sentAt: number, changes: object = {}) => ({
	messageId: id(message),
	sentAt,
	conversation: conversation(),
	place: place(),
	...changes,
});
const page = (hits: readonly object[], changes: object = {}) => ({
	accountId,
	hits,
	nextBefore: null,
	oldestAt: 1,
	complete: true,
	...changes,
});

function answering(value: unknown, status = 200) {
	const sent: { url: string; body: string; type: string | null }[] = [];
	const transport = {
		async fetch(request: Request): Promise<Response> {
			assert.equal(request.method, "POST");
			sent.push({
				url: request.url,
				body: await request.text(),
				type: request.headers.get("content-type"),
			});
			return new Response(JSON.stringify(value), {
				status,
				headers: { "content-type": "application/json" },
			});
		},
	};
	return { sent, client: createApiClient({ transport, baseUrl: new URL(`${origin}/`) }) };
}
async function refused(operation: Promise<unknown>, code: ApiClientError["code"]): Promise<void> {
	await assert.rejects(operation, (error: unknown) => {
		assert.ok(error instanceof ApiClientError);
		assert.equal(error.code, code);
		assert.doesNotMatch(`${error.message}${error.stack}`, /needle/);
		return true;
	});
}

test("sends the query in the body and never in the address", async () => {
	const answer = page([hit(8, 5), hit(7, 5), hit(9, 4)], { nextBefore: cursor(4, 9) });
	const { client, sent } = answering(answer);
	assert.deepEqual(await client.searchMail(accountId, 'needle "é'), answer);
	assert.deepEqual(await client.searchMail(accountId, "needle", cursor(6, 1)), answer);
	assert.deepEqual(sent, [
		{
			url: `${origin}/api/v1/search`,
			body: `{"accountId":"${accountId}","before":null,"query":"needle \\"é"}`,
			type: "application/json",
		},
		{
			url: `${origin}/api/v1/search`,
			body: `{"accountId":"${accountId}","before":"${cursor(6, 1)}","query":"needle"}`,
			type: "application/json",
		},
	]);
});

test("accepts an empty answer and a mail without a known place", async () => {
	for (const answer of [
		page([], { oldestAt: null, complete: false }),
		page([hit(8, 9, { place: null }), hit(7, 0, { place: place({ field: "people" }) })]),
	])
		assert.deepEqual(await answering(answer).client.searchMail(accountId, "needle"), answer);
});

test("refuses a wrong id, query or cursor before anything is sent", async () => {
	const { client, sent } = answering(page([]));
	for (const operation of [
		() => client.searchMail("x", "needle"),
		() => client.searchMail(accountId, ""),
		() => client.searchMail(accountId, 5 as never),
		() => client.searchMail(accountId, "needle \ud800"),
		() => client.searchMail(accountId, "needle".repeat(1000)),
		() => client.searchMail(accountId, "needle", ""),
		() => client.searchMail(accountId, "needle", `5.${id(9)}`),
		() => client.searchMail(accountId, "needle", `05.${id(9)}.${seal}`),
		() => client.searchMail(accountId, "needle", `5.${id(9)}.${seal.toUpperCase()}`),
		() => client.searchMail(accountId, "needle", `5.${id(9)}.${seal}.${seal}`),
	])
		await refused(operation(), "CLIENT_INVALID_REQUEST");
	assert.deepEqual(sent, []);
});

test("refuses an answer that doesn't belong to the search or isn't in order", async () => {
	const other = id(101);
	for (const [answer, before = null] of [
		[page([], { accountId: other })],
		[page([hit(8, 5, { conversation: conversation({ accountId: other }) })])],
		[page([hit(8, 5, { conversation: conversation({ lastMessageAt: 4 }) })])],
		[page([hit(8, 5, { conversation: conversation({ lastMessageAt: null }) })])],
		[page([hit(8, 5, { conversation: { ...conversation(), channel: "chat" } })])],
		[page([hit(7, 4), hit(8, 5)])],
		[page([hit(7, 5), hit(8, 5)])],
		[page([hit(7, 5), hit(7, 5)])],
		[page([hit(8, 5)]), cursor(5, 8)],
		[page([hit(8, 5)]), cursor(4, 9)],
		[page([hit(8, 5)], { nextBefore: cursor(4, 8) })],
		[page([hit(8, 5)], { nextBefore: `5.${id(8)}` })],
		[page([], { nextBefore: cursor(4, 8) })],
		[page(Array.from({ length: 51 }, (_, index) => hit(900 - index, 5)))],
	] as readonly (readonly [object, (string | null)?])[])
		await refused(
			answering(answer).client.searchMail(accountId, "needle", before),
			"CLIENT_INVALID_RESPONSE",
		);
});

test("refuses an extra, missing or wrong member at every level", async () => {
	const { complete: _, ...open } = page([]);
	const { match: __, ...cut } = place();
	for (const answer of [
		null,
		[],
		open,
		page([], { total: 5 }),
		page([], { complete: 1 }),
		page([], { oldestAt: -1 }),
		page([], { hits: {} }),
		page([hit(8, 5, { score: 1 })]),
		page([hit(8, 5, { messageId: "x" })]),
		page([hit(8, 1.5)]),
		page([hit(8, 5, { conversation: conversation({ extra: 1 }) })]),
		page([hit(8, 5, { place: cut })]),
		page([hit(8, 5, { place: place({ untrusted: false }) })]),
		page([hit(8, 5, { place: place({ field: "bcc" }) })]),
		page([hit(8, 5, { place: place({ after: "x".repeat(257) }) })]),
		page([hit(8, 5, { place: "needle" })]),
	])
		await refused(
			answering(answer).client.searchMail(accountId, "needle"),
			"CLIENT_INVALID_RESPONSE",
		);
});

test("passes on the hub's refusals", async () => {
	for (const [status, code] of [
		[400, "INVALID_REQUEST"],
		[403, "FORBIDDEN"],
		[404, "NOT_FOUND"],
		[503, "UNAVAILABLE"],
	] as const)
		await refused(answering({ code }, status).client.searchMail(accountId, "needle"), code);
});
