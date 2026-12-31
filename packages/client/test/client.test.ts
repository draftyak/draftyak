import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ApiClientError, createApiClient } from "@draftyak/client";
import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import { OwnerSettings } from "@draftyak/protocol/entities/settings";

type Client = ReturnType<typeof createApiClient>;
type Operation = (client: Client) => Promise<unknown>;
const origin = "https://dytest-hub.example.invalid";
const id = (value: number): string => String(value).padStart(26, "0");
const accountId = id(100);
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;
let globalFetchCalls = 0;

beforeEach(() => {
	globalFetchCalls = 0;
	globalThis.fetch = async () => {
		globalFetchCalls += 1;
		throw new Error("DYTEST unexpected global network");
	};
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	assert.equal(globalFetchCalls, 0);
});

function settings() {
	return OwnerSettings.parse({
		zone: "UTC",
		workingHours: { days: ["mon", "tue"], start: "09:00", end: "17:00" },
	});
}

function record(sequence = 100) {
	return {
		account: Account.parse({
			id: id(sequence),
			userId: id(200),
			alias: "dytest-client",
			channel: "email",
			mode: "full",
			status: "active",
			deletionDeadline: null,
			historyLimitDays: 30,
			disclosureVersion: 1,
			createdAt: 1,
			pluginInstanceId: id(300),
			address: "dytest-owner@example.invalid",
		}),
		generation: 1,
	};
}

const outboxId = id(500);
const notBefore = Date.UTC(2027, 0, 15, 8);

function send(sequence = 500) {
	const item = OutboxItem.parse({
		id: id(sequence),
		accountId,
		draftId: id(600),
		rev: 1,
		proposedBy: { kind: "owner", id: id(200) },
		contentHash: "0".repeat(64),
		flagsHash: "1".repeat(64),
		notBefore,
		deliverBy: notBefore + 900_000,
		requiredApprovals: 1,
		createdAt: 1,
		updatedAt: 2,
		state: "SCHEDULED",
		stateReason: null,
	});
	return {
		item,
		summary: {
			outboxId: item.id,
			accountId,
			alias: "dytest-client",
			destination: "dytest-recipient@example.invalid",
			destinationTruncated: false,
			moreRecipients: 2,
			schedule: {
				kind: "at",
				notBefore,
				zone: "UTC",
				localWallTime: "2027-01-15T08:00+00:00",
				latenessSec: 900,
				holdIfNewInbound: true,
			},
			deliverBy: notBefore + 900_000,
		},
		inConversation: true,
		accountMode: "full",
		hold: { kind: "read", since: 3 },
	};
}

function sendPage() {
	return {
		scheduling: { mode: "sidecar", scheduler: "running", syncPaused: false },
		holdsKnown: true,
		sends: [send(), { ...send(501), hold: null }],
		nextId: id(501),
	};
}

const cancelled = { outboxId, outcome: "cancelled", state: "CANCELLED", stateReason: null };

function instance(sequence = 700) {
	return {
		id: id(sequence),
		name: "DYTEST model",
		pluginId: "ai-chat-completions",
		profile: "chat-completions-v1",
		endpoint: "http://192.168.1.20:8080/v1/chat/completions",
		model: "dytest-model",
		configurationRevision: 1,
		state: "enabled",
		destination: "local-network",
		training: "may-train",
	};
}
const instanceList = () => ({
	instances: [
		instance(),
		{
			...instance(701),
			model: null,
			state: "removing",
			destination: null,
			training: "no-train",
		},
	],
});
const savedInstance = () => ({ outcome: "saved", instance: instance() });
const newInstance = () => ({
	name: "DYTEST model",
	pluginId: "ai-messages-api",
	profile: "messages-api-v1",
	model: "dytest-model",
	training: "no-train" as const,
	server: null,
});

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function fake(run: (request: Request, index: number) => Response | Promise<Response>) {
	const requests: Request[] = [];
	const transport = {
		async fetch(request: Request): Promise<Response> {
			requests.push(request);
			return run(request, requests.length - 1);
		},
	};
	return { transport, requests };
}

function clientWith(run: (request: Request, index: number) => Response | Promise<Response>) {
	const fixture = fake(run);
	return {
		...fixture,
		client: createApiClient({ transport: fixture.transport, baseUrl: new URL(`${origin}/`) }),
	};
}

function fixed(code: ApiClientError["code"]) {
	return (error: unknown) => {
		assert.ok(error instanceof ApiClientError);
		assert.equal(error.name, "ApiClientError");
		assert.equal(error.message, "API request failed");
		assert.equal(error.code, code);
		assert.equal("cause" in error, false);
		return true;
	};
}

test("uses the four actual methods, paths, query and canonical JSON through the injected transport", async () => {
	const page = { accounts: [record()], nextId: null };
	const results = [settings(), settings(), record(), page, page];
	const fixture = clientWith((_request, index) => json(results[index]));
	const input = settings();
	Object.freeze(input.workingHours.days);
	Object.freeze(input.workingHours);
	Object.freeze(input);
	const before = JSON.stringify(input);
	assert.deepEqual(await fixture.client.getOwnerSettings(), settings());
	assert.deepEqual(await fixture.client.putOwnerSettings(input), settings());
	assert.deepEqual(await fixture.client.getAccount(accountId), record());
	assert.deepEqual(await fixture.client.pageAccounts(), page);
	assert.deepEqual(await fixture.client.pageAccounts(id(50)), page);
	assert.equal(JSON.stringify(input), before);

	assert.deepEqual(
		fixture.requests.map((request) => [request.method, request.url]),
		[
			["GET", `${origin}/api/v1/settings`],
			["PUT", `${origin}/api/v1/settings`],
			["GET", `${origin}/api/v1/accounts/${accountId}`],
			["GET", `${origin}/api/v1/accounts`],
			["GET", `${origin}/api/v1/accounts?afterId=${id(50)}`],
		],
	);
	for (const [index, request] of fixture.requests.entries()) {
		assert.ok(request instanceof Request);
		assert.equal(request.headers.get("accept"), "application/json");
		assert.equal(request.headers.get("authorization"), null);
		assert.equal(request.headers.get("cookie"), null);
		if (index === 1) {
			assert.equal(request.headers.get("content-type"), "application/json");
			assert.equal(
				await request.text(),
				'{"workingHours":{"days":["mon","tue"],"end":"17:00","start":"09:00"},"zone":"UTC"}',
			);
		} else {
			assert.equal(request.body, null);
			assert.equal(request.headers.get("content-type"), null);
		}
	}
	assert.equal(Object.isFrozen(fixture.client), true);
	assert.deepEqual(Object.keys(fixture.client).sort(), [
		"acknowledgeSchedulingNotice",
		"askForDraft",
		"cancelOutboxItem",
		"changeAiInstance",
		"chooseAccountProvider",
		"createAiInstance",
		"discardDraft",
		"getAccount",
		"getAccountRouting",
		"getCurrentDraft",
		"getDraftRun",
		"getMessageBody",
		"getOutboxItem",
		"getOwnerSettings",
		"getSchedulingNotice",
		"listAiInstances",
		"listConversationDrafts",
		"pageAccounts",
		"pageConversations",
		"pageDraftRevisions",
		"pageMessages",
		"pageOutboxItems",
		"pageScheduledSends",
		"putOwnerSettings",
		"removeAiInstance",
		"requestDraftSend",
		"saveDraftRevision",
		"startReplyDraft",
		"stopAutoDraft",
		"stopDraftRun",
		"withdrawProvider",
	]);
});

test("clones an admitted base URL and rejects URL authority or path ambiguity", async () => {
	const baseUrl = new URL(`${origin}/`);
	const fixture = fake(() => json(settings()));
	const client = createApiClient({ transport: fixture.transport, baseUrl });
	baseUrl.hostname = "dytest-other.example.invalid";
	baseUrl.pathname = "/DYTEST-other/";
	await client.getOwnerSettings();
	assert.equal(fixture.requests[0]?.url, `${origin}/api/v1/settings`);
	const http = fake(() => json(settings()));
	await createApiClient({
		transport: http.transport,
		baseUrl: new URL("http://dytest-hub.example.invalid/"),
	}).getOwnerSettings();
	assert.equal(http.requests[0]?.url, "http://dytest-hub.example.invalid/api/v1/settings");
	for (const value of [
		"ftp://dytest-hub.example.invalid/",
		`${origin}/api/`,
		`${origin}/?DYTEST=query`,
		`${origin}/#DYTEST-fragment`,
		"https://dytest-user@dytest-hub.example.invalid/",
	]) {
		assert.throws(
			() => createApiClient({ transport: fixture.transport, baseUrl: new URL(value) }),
			fixed("CLIENT_INVALID_REQUEST"),
		);
	}
	assert.equal(fixture.requests.length, 1);
});

test("requires the URL brand without consulting input href or coercion hooks", async () => {
	const fixture = fake(() => json(settings()));
	let reads = 0;
	const hostile = () => {
		reads += 1;
		throw new Error("DYTEST URL hook must remain unread");
	};
	for (const baseUrl of [
		{ href: `${origin}/` },
		Object.defineProperty({}, "href", { get: hostile }),
		Object.create(URL.prototype),
		Object.create(URL.prototype, { href: { value: `${origin}/` } }),
		{ toString: hostile, [Symbol.toPrimitive]: hostile },
	]) {
		assert.throws(
			() => createApiClient({ transport: fixture.transport, baseUrl: baseUrl as URL }),
			fixed("CLIENT_INVALID_REQUEST"),
		);
	}
	assert.equal(reads, 0);
	assert.equal(fixture.requests.length, 0);
	const baseUrl = new URL(`${origin}/`);
	Object.defineProperty(baseUrl, "href", { get: hostile });
	await createApiClient({ transport: fixture.transport, baseUrl }).getOwnerSettings();
	assert.equal(reads, 0);
	assert.equal(fixture.requests[0]?.url, `${origin}/api/v1/settings`);
});

test("rejects invalid canonical input before invoking transport", async () => {
	const fixture = clientWith(() => {
		throw new Error("DYTEST should not fetch");
	});
	for (const input of [
		{ ...settings(), zone: "UTC\n" },
		{ ...settings(), DYTEST_extra: true },
		{ ...settings(), workingHours: { days: ["mon", "mon"], start: "09:00", end: "17:00" } },
		{ ...settings(), workingHours: { days: ["mon"], start: "17:00", end: "09:00" } },
	])
		await assert.rejects(fixture.client.putOwnerSettings(input), fixed("CLIENT_INVALID_REQUEST"));
	for (const invalid of ["../DYTEST", "01arz3ndektsv4rrffq69g5fav", `${accountId}\n`, ""]) {
		await assert.rejects(fixture.client.getAccount(invalid), fixed("CLIENT_INVALID_REQUEST"));
		await assert.rejects(fixture.client.pageAccounts(invalid), fixed("CLIENT_INVALID_REQUEST"));
	}
	assert.equal(fixture.requests.length, 0);
});

test("validates direct settings, point-account identity and exact envelope keys", async () => {
	const cases: readonly [Operation, unknown][] = [
		[(client) => client.getOwnerSettings(), { ...settings(), DYTEST_extra: true }],
		[(client) => client.putOwnerSettings(settings()), { ...settings(), zone: "UTC\n" }],
		[(client) => client.getOwnerSettings(), { settings: settings() }],
		[(client) => client.getAccount(accountId), record(101)],
		[(client) => client.getAccount(accountId), { ...record(), generation: 0 }],
		[(client) => client.getAccount(accountId), { ...record(), generation: 1.5 }],
		[
			(client) => client.getAccount(accountId),
			{ ...record(), generation: Number.MAX_SAFE_INTEGER + 1 },
		],
		[(client) => client.getAccount(accountId), { ...record(), DYTEST_extra: true }],
		[
			(client) => client.getAccount(accountId),
			{ account: { ...record().account, DYTEST_extra: true }, generation: 1 },
		],
		[
			(client) => client.getAccount(accountId),
			{
				account: { ...record().account, status: "credential_lost", deletionDeadline: null },
				generation: 1,
			},
		],
		[(client) => client.pageAccounts(), { accounts: [record()], nextId: null, DYTEST_extra: true }],
		[(client) => client.pageAccounts(), { accounts: [record()] }],
		[
			(client) => client.pageAccounts(),
			{ accounts: [{ ...record(), generation: 0 }], nextId: null },
		],
	];
	for (const [operation, value] of cases) {
		const fixture = clientWith(() => json(value));
		await assert.rejects(operation(fixture.client), fixed("CLIENT_INVALID_RESPONSE"));
		assert.equal(fixture.requests.length, 1);
	}
});

test("preserves documented page data without inventing ordering, cursor-last or owner authority rules", async () => {
	const page = { accounts: [record(102), record(101)], nextId: id(999) };
	const fixture = clientWith(() => json(page));
	assert.deepEqual(await fixture.client.pageAccounts(null), page);
	assert.equal(new URL(fixture.requests[0]?.url as string).search, "");
	const hundred = {
		accounts: Array.from({ length: 100 }, (_, index) => record(index + 1)),
		nextId: null,
	};
	assert.deepEqual(await clientWith(() => json(hundred)).client.pageAccounts(), hundred);
	const excessive = { accounts: [...hundred.accounts, record(101)], nextId: null };
	await assert.rejects(
		clientWith(() => json(excessive)).client.pageAccounts(),
		fixed("CLIENT_INVALID_RESPONSE"),
	);
});

test("accepts only native status/code pairs documented for each actual operation", async () => {
	const operations: readonly [Operation, boolean][] = [
		[(client) => client.getOwnerSettings(), true],
		[(client) => client.putOwnerSettings(settings()), false],
		[(client) => client.getAccount(accountId), true],
		[(client) => client.pageAccounts(), false],
		[(client) => client.getSchedulingNotice(), false],
		[(client) => client.acknowledgeSchedulingNotice(), false],
		[(client) => client.pageScheduledSends(), false],
		[(client) => client.cancelOutboxItem(outboxId), true],
		[(client) => client.listAiInstances(), false],
		[(client) => client.getAccountRouting(accountId), true],
		[(client) => client.chooseAccountProvider(accountId, null, 0), true],
		[(client) => client.withdrawProvider(accountId, id(700)), false],
		[(client) => client.stopAutoDraft(accountId), false],
		[(client) => client.createAiInstance(newInstance()), false],
		[(client) => client.changeAiInstance(id(700), { configurationRevision: 1 }), false],
		[(client) => client.removeAiInstance(id(700)), false],
		[(client) => client.askForDraft({ ...ask, instruction: "" }), true],
		[(client) => client.getDraftRun(id(700)), true],
		[(client) => client.stopDraftRun(id(700)), true],
	];
	for (const [operation, permitsNotFound] of operations) {
		for (const [status, code] of [
			[400, "INVALID_REQUEST"],
			[403, "FORBIDDEN"],
			[503, "UNAVAILABLE"],
		] as const) {
			await assert.rejects(operation(clientWith(() => json({ code }, status)).client), fixed(code));
		}
		await assert.rejects(
			operation(clientWith(() => json({ code: "NOT_FOUND" }, 404)).client),
			fixed(permitsNotFound ? "NOT_FOUND" : "CLIENT_INVALID_RESPONSE"),
		);
	}
	for (const [status, value] of [
		[400, { code: "FORBIDDEN" }],
		[403, { code: "FORBIDDEN", DYTEST_extra: "private detail" }],
		[503, settings()],
		[500, { code: "UNAVAILABLE" }],
		[201, settings()],
		[200, { code: "FORBIDDEN" }],
	] as const) {
		await assert.rejects(
			clientWith(() => json(value, status)).client.getOwnerSettings(),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	}
});

test("uses the actual byte caps of each operation on complete valid JSON", async () => {
	for (const [operation, value, maxBytes] of [
		[
			(client: Client) => client.pageConversations(accountId),
			{ accountId, conversations: [], nextBefore: null },
			1024 * 1024,
		],
		[
			(client: Client) => client.pageMessages(id(200)),
			{ conversationId: id(200), messages: [], nextBefore: null },
			1024 * 1024,
		],
		[
			(client: Client) => client.getMessageBody(id(300)),
			{
				messageId: id(300),
				conversationId: id(200),
				accountId,
				body: {
					text: "DYTEST",
					removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
					links: [],
					suspectedInstructions: false,
				},
				bodyRefusal: null,
				attachments: [],
			},
			1024 * 1024,
		],
		[(client: Client) => client.getOwnerSettings(), settings(), 4096],
		[(client: Client) => client.getAccount(accountId), record(), 1024 * 1024],
		[(client: Client) => client.getSchedulingNotice(), { acknowledgedAt: 1 }, 4096],
		[(client: Client) => client.acknowledgeSchedulingNotice(), { acknowledgedAt: 1 }, 4096],
		[(client: Client) => client.pageScheduledSends(), sendPage(), 256 * 1024],
		[(client: Client) => client.cancelOutboxItem(outboxId), cancelled, 4096],
		[(client: Client) => client.listAiInstances(), instanceList(), 128 * 1024],
		[(client: Client) => client.getAccountRouting(accountId), routing(), 32 * 1024],
		[(client: Client) => client.stopAutoDraft(accountId), tightened, 4096],
		[(client: Client) => client.createAiInstance(newInstance()), savedInstance(), 4096],
		[
			(client: Client) => client.changeAiInstance(id(700), { configurationRevision: 1 }),
			savedInstance(),
			4096,
		],
		[
			(client: Client) => client.removeAiInstance(id(700)),
			{ outcome: "removed", notices: [] },
			64 * 1024,
		],
	] as const) {
		const encoded = JSON.stringify(value);
		const exact = encoded + " ".repeat(maxBytes - encoder.encode(encoded).length);
		assert.equal(encoder.encode(exact).length, maxBytes);
		assert.deepEqual(
			await operation(
				clientWith(() => new Response(exact, { headers: { "content-type": "application/json" } }))
					.client,
			),
			value,
		);
		await assert.rejects(
			operation(
				clientWith(
					() => new Response(`${exact} `, { headers: { "content-type": "application/json" } }),
				).client,
			),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	}
});

test("maps malformed JSON, UTF-8, BOM and MIME to a fixed local response error", async () => {
	const valid = JSON.stringify(settings());
	const fixtures = [
		() => new Response('{"DYTEST":', { headers: { "content-type": "application/json" } }),
		() =>
			new Response(Uint8Array.from([0xef, 0xbb, 0xbf, ...encoder.encode(valid)]), {
				headers: { "content-type": "application/json" },
			}),
		() =>
			new Response(Uint8Array.from([...encoder.encode(valid), 0xc3, 0x28]), {
				headers: { "content-type": "application/json" },
			}),
		() => new Response(valid, { headers: { "content-type": "text/plain" } }),
	];
	for (const response of fixtures) {
		await assert.rejects(
			clientWith(response).client.getOwnerSettings(),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	}
});

test("pre-aborted calls do not invoke transport for any method", async () => {
	const abort = new AbortController();
	abort.abort(new Error("DYTEST-private-abort-detail"));
	const fixture = clientWith(() => {
		throw new Error("DYTEST should not fetch");
	});
	const options = { signal: abort.signal };
	for (const operation of [
		() => fixture.client.getOwnerSettings(options),
		() => fixture.client.putOwnerSettings(settings(), options),
		() => fixture.client.getAccount(accountId, options),
		() => fixture.client.pageAccounts(null, options),
		() => fixture.client.getSchedulingNotice(options),
		() => fixture.client.acknowledgeSchedulingNotice(options),
		() => fixture.client.pageScheduledSends(null, options),
		() => fixture.client.cancelOutboxItem(outboxId, options),
		() => fixture.client.listAiInstances(options),
		() => fixture.client.getAccountRouting(accountId, options),
		() => fixture.client.chooseAccountProvider(accountId, null, 0, options),
		() => fixture.client.withdrawProvider(accountId, id(700), options),
		() => fixture.client.stopAutoDraft(accountId, options),
		() => fixture.client.createAiInstance(newInstance(), options),
		() => fixture.client.changeAiInstance(id(700), { configurationRevision: 1 }, options),
		() => fixture.client.removeAiInstance(id(700), options),
	])
		await assert.rejects(operation(), fixed("CLIENT_ABORTED"));
	assert.equal(fixture.requests.length, 0);
});

test("propagates the real abort signal to Request and uses actual signal state for transport failure", async () => {
	const abort = new AbortController();
	let requestSignal: AbortSignal | undefined;
	const fixture = clientWith((request) => {
		requestSignal = request.signal;
		assert.equal(request.signal.aborted, false);
		abort.abort(new Error("DYTEST-private-abort-detail"));
		assert.equal(request.signal.aborted, true);
		throw new Error("DYTEST-transport-private-detail");
	});
	await assert.rejects(
		fixture.client.getOwnerSettings({ signal: abort.signal }),
		fixed("CLIENT_ABORTED"),
	);
	assert.ok(requestSignal instanceof AbortSignal);
	assert.equal(requestSignal.aborted, true);
	assert.equal(fixture.requests.length, 1);
});

test("an abort-ignoring transport's returned body is cancelled and joined before rejection", async () => {
	const abort = new AbortController();
	let finishCancel!: () => void;
	const cleanup = new Promise<void>((resolve) => {
		finishCancel = resolve;
	});
	let markCancel!: () => void;
	const entered = new Promise<void>((resolve) => {
		markCancel = resolve;
	});
	let pulls = 0;
	let cancels = 0;
	const stream = new ReadableStream<Uint8Array>(
		{
			pull() {
				pulls += 1;
			},
			cancel() {
				cancels += 1;
				markCancel();
				return cleanup;
			},
		},
		{ highWaterMark: 0 },
	);
	const fixture = clientWith(() => {
		abort.abort();
		return new Response(stream, { headers: { "content-type": "application/json" } });
	});
	const operation = fixture.client.getOwnerSettings({ signal: abort.signal });
	let settled = false;
	void operation.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await entered;
	for (let index = 0; index < 8; index += 1) await Promise.resolve();
	assert.equal(settled, false);
	assert.equal(pulls, 0);
	assert.equal(cancels, 1);
	assert.equal(stream.locked, true);
	finishCancel();
	await assert.rejects(operation, fixed("CLIENT_ABORTED"));
	assert.equal(cancels, 1);
	assert.equal(stream.locked, false);
});

test("opaque hostile transport rejections cannot supply a native code or invoke traps", async () => {
	let prototypes = 0;
	let getters = 0;
	const reasons: unknown[] = [
		new Proxy(
			{},
			{
				getPrototypeOf() {
					prototypes += 1;
					throw new Error("DYTEST-prototype-private-detail");
				},
				get() {
					getters += 1;
					throw new Error("DYTEST-getter-private-detail");
				},
			},
		),
		Object.create(ApiClientError.prototype, {
			code: {
				get() {
					getters += 1;
					throw new Error("DYTEST-code-private-detail");
				},
			},
		}),
		Object.create(ApiClientError.prototype, { code: { value: "FORBIDDEN" } }),
	];
	for (const reason of reasons) {
		const fixture = clientWith(() => Promise.reject(reason));
		let fulfilled = false;
		let refusal: unknown;
		try {
			await fixture.client.getOwnerSettings();
			fulfilled = true;
		} catch (error) {
			refusal = error;
		}
		assert.equal(fulfilled, false);
		assert.equal(refusal === reason, false);
		assert.equal(prototypes, 0);
		assert.equal(getters, 0);
		fixed("CLIENT_UNAVAILABLE")(refusal);
		assert.equal(fixture.requests.length, 1);
	}
});

test("rejects overflowed raw account values before JSON normalization can rehabilitate them", async () => {
	const expected = record();
	assert.equal(expected.account.status, "active");
	assert.equal(expected.account.deletionDeadline, null);
	const original = JSON.stringify(expected);
	const marker = '"deletionDeadline":null';
	assert.equal(original.split(marker).length - 1, 1);
	const raw = original.replace(marker, '"deletionDeadline":1e999');
	const inflated = JSON.parse(raw);
	assert.equal(inflated.account.deletionDeadline, Infinity);
	assert.equal(Account.safeParse(inflated.account).success, false);
	const normalized = JSON.parse(JSON.stringify(inflated));
	assert.deepEqual(normalized, expected);
	assert.deepEqual(Account.parse(normalized.account), expected.account);

	const fixture = clientWith(
		() =>
			new Response(raw, {
				headers: { "content-type": "application/json" },
			}),
	);
	await assert.rejects(fixture.client.getAccount(accountId), fixed("CLIENT_INVALID_RESPONSE"));
	assert.equal(fixture.requests.length, 1);
});

test("reads and confirms the scheduling notice, lists sends and cancels one without a request body", async () => {
	const results = [
		{ acknowledgedAt: null },
		{ acknowledgedAt: 5 },
		sendPage(),
		{ ...sendPage(), holdsKnown: false, sends: [], nextId: null },
		cancelled,
		{ outboxId, outcome: "unchanged", state: "SENDING", stateReason: null },
		{ outboxId, outcome: "unchanged", state: "NEEDS_REAPPROVAL", stateReason: "missed" },
	];
	const { client, requests } = clientWith((_request, index) => json(results[index]));
	const received = [
		await client.getSchedulingNotice(),
		await client.acknowledgeSchedulingNotice(),
		await client.pageScheduledSends(),
		await client.pageScheduledSends(id(501)),
		await client.cancelOutboxItem(outboxId),
		await client.cancelOutboxItem(outboxId),
		await client.cancelOutboxItem(outboxId),
	];
	assert.deepEqual(received, results);
	const base = `${origin}/api/v1/scheduling`;
	const cancel = ["POST", `${base}/outbox/${outboxId}/cancel`];
	assert.deepEqual(
		requests.map((request) => [request.method, request.url]),
		[
			["GET", `${base}/notice`],
			["PUT", `${base}/notice`],
			["GET", `${base}/outbox`],
			["GET", `${base}/outbox?afterId=${id(501)}`],
			cancel,
			cancel,
			cancel,
		],
	);
	for (const request of requests) {
		assert.equal(request.body, null);
		assert.equal(request.headers.get("content-type"), null);
		assert.equal(request.headers.get("accept"), "application/json");
	}
	for (const value of ["", "../notice", `${outboxId}/x`, outboxId.slice(1), 5 as unknown as string])
		for (const call of [client.cancelOutboxItem(value), client.pageScheduledSends(value)])
			await assert.rejects(call, fixed("CLIENT_INVALID_REQUEST"));
	assert.equal(requests.length, results.length);
});

test("lists the provider instances without a request body", async () => {
	const full = {
		instances: Array.from({ length: 32 }, (_, index) => ({
			...instance(700 + index),
			name: "N".repeat(64),
			pluginId: `@${"p".repeat(100)}/${"q".repeat(112)}`,
			profile: "p".repeat(64),
			endpoint: `https://server.example/${"a".repeat(2025)}`,
			model: "m".repeat(256),
			configurationRevision: Number.MAX_SAFE_INTEGER,
		})),
	};
	assert.equal(full.instances[0]?.pluginId.length, 214);
	assert.equal(full.instances[0]?.endpoint.length, 2048);
	const results = [instanceList(), { instances: [] }, full];
	const { client, requests } = clientWith((_request, index) => json(results[index]));
	assert.deepEqual(
		[
			await client.listAiInstances(),
			await client.listAiInstances(),
			await client.listAiInstances(),
		],
		results,
	);
	for (const request of requests) {
		assert.deepEqual([request.method, request.url], ["GET", `${origin}/api/v1/ai/instances`]);
		assert.equal(request.body, null);
		assert.equal(request.headers.get("content-type"), null);
		assert.equal(request.headers.get("accept"), "application/json");
	}
});

test("refuses a provider instance that is malformed, could mislead or says too much", async () => {
	for (const change of [
		{ id: "DYTEST" },
		{ name: "" },
		{ name: " DYTEST" },
		{ name: "DYTEST\u202e" },
		{ name: "N".repeat(65) },
		{ pluginId: "p".repeat(215) },
		{ pluginId: null },
		{ profile: "p".repeat(65) },
		{ endpoint: "" },
		{ endpoint: "DYTEST" },
		{ endpoint: "ftp://server.example/v1" },
		{ endpoint: "https://SERVER.example/v1" },
		{ endpoint: "https://dytest@server.example/v1" },
		{ endpoint: "https://:dytest@server.example/v1" },
		{ endpoint: "https://server.example/v1?key=dytest" },
		{ endpoint: "https://server.example/v1#dytest" },
		{ endpoint: `https://server.example/${"a".repeat(2026)}` },
		{ model: "" },
		{ model: "m".repeat(257) },
		{ model: undefined },
		{ configurationRevision: 0 },
		{ configurationRevision: 1.5 },
		{ configurationRevision: "1" },
		{ state: "ENABLED" },
		{ state: ["enabled"] },
		{ destination: "lan" },
		{ destination: undefined },
		{ training: "sometimes" },
		{ training: true },
		{ training: undefined },
		{ credentialRef: id(800) },
	])
		await assert.rejects(
			clientWith(() =>
				json({ instances: [{ ...instance(), ...change }] }),
			).client.listAiInstances(),
			fixed("CLIENT_INVALID_RESPONSE"),
			JSON.stringify(change),
		);
	for (const value of [
		{},
		[],
		{ instances: null },
		{ instances: { length: 0 } },
		{ instances: [null] },
		{ instances: Array.from({ length: 33 }, () => instance()) },
		{ ...instanceList(), nextId: null },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.listAiInstances(),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
});

const routing = () => ({
	accountId,
	automatic: true,
	permissions: [
		{ lapsed: null, providerId: id(700), since: 1 },
		{ lapsed: "device", providerId: id(701), since: 0 },
	],
	providerId: id(700),
	refusal: null,
	revision: 12,
});
const noProvider = () => ({
	...routing(),
	automatic: false,
	permissions: [],
	providerId: null,
	refusal: "not-chosen",
});

test("reads an account's provider and chooses another, or none, for the state it saw", async () => {
	const answers = [
		routing(),
		{ outcome: "chosen", routing: routing() },
		{ outcome: "stale", routing: noProvider() },
	];
	const { client, requests } = clientWith((_request, index) => json(answers[index]));
	assert.deepEqual(await client.getAccountRouting(accountId), answers[0]);
	assert.deepEqual(await client.chooseAccountProvider(accountId, id(700), 12), answers[1]);
	assert.deepEqual(await client.chooseAccountProvider(accountId, null, 0), answers[2]);
	const url = `${origin}/api/v1/ai/accounts/${accountId}`;
	assert.deepEqual(
		requests.map((request) => [request.method, request.url]),
		[
			["GET", `${url}/routing`],
			["PUT", `${url}/provider`],
			["PUT", `${url}/provider`],
		],
	);
	assert.equal(requests[0]?.body, null);
	assert.equal(await requests[1]?.text(), `{"instanceId":"${id(700)}","revision":12}`);
	assert.equal(await requests[2]?.text(), '{"instanceId":null,"revision":0}');
	assert.equal(requests[1]?.headers.get("content-type"), "application/json");
	for (const call of [
		() => client.getAccountRouting("DYTEST"),
		() => client.chooseAccountProvider("DYTEST", null, 0),
		() => client.chooseAccountProvider(accountId, "DYTEST", 0),
		() => client.chooseAccountProvider(accountId, null, -1),
		() => client.chooseAccountProvider(accountId, null, 1.5),
	])
		await assert.rejects(call, fixed("CLIENT_INVALID_REQUEST"));
	assert.equal(requests.length, 3);
});

test("refuses an account's provider that contradicts itself or belongs to another account", async () => {
	const permission = { lapsed: null, providerId: id(700), since: 1 };
	for (const value of [
		{ ...routing(), accountId: id(2) },
		{ ...routing(), refusal: "provider" },
		{ ...routing(), providerId: null },
		{ ...noProvider(), automatic: true },
		{ ...noProvider(), refusal: "DYTEST" },
		{ ...routing(), revision: -1 },
		{ ...routing(), permissions: [{ ...permission, lapsed: "DYTEST" }] },
		{ ...routing(), permissions: [{ ...permission, since: "1" }] },
		{ ...routing(), permissions: [{ ...permission, credential: "DYTEST" }] },
		{ ...routing(), permissions: Array.from({ length: 257 }, () => permission) },
		{ ...routing(), endpoint: "https://dytest.example.invalid/" },
	]) {
		await assert.rejects(
			clientWith(() => json(value)).client.getAccountRouting(accountId),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
		await assert.rejects(
			clientWith(() => json({ outcome: "chosen", routing: value })).client.chooseAccountProvider(
				accountId,
				id(700),
				0,
			),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	}
	await assert.rejects(
		clientWith(() => json({ outcome: "DYTEST", routing: routing() })).client.chooseAccountProvider(
			accountId,
			null,
			0,
		),
		fixed("CLIENT_INVALID_RESPONSE"),
	);
});

const tightened = { autoDraftStopped: true, consentWithdrawn: false };

test("takes a provider or its drafting back for one account, without a body", async () => {
	const { client, requests } = clientWith(() => json(tightened));
	assert.deepEqual(await client.withdrawProvider(accountId, id(700)), tightened);
	assert.deepEqual(await client.stopAutoDraft(accountId), tightened);
	assert.deepEqual(
		requests.map((request) => [request.method, request.url, request.body]),
		[
			["POST", `${origin}/api/v1/policy/providers/${accountId}/${id(700)}/withdraw`, null],
			["POST", `${origin}/api/v1/policy/auto-draft/${accountId}/stop`, null],
		],
	);
	for (const call of [
		() => client.withdrawProvider("DYTEST", id(700)),
		() => client.withdrawProvider(accountId, "DYTEST"),
		() => client.stopAutoDraft("DYTEST"),
	])
		await assert.rejects(call, fixed("CLIENT_INVALID_REQUEST"));
	assert.equal(requests.length, 2);
	for (const value of [
		{ autoDraftStopped: true },
		{ ...tightened, consentWithdrawn: "false" },
		{ ...tightened, accountId },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.withdrawProvider(accountId, id(700)),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
});

test("adds, changes and removes a provider instance with what its owner entered", async () => {
	const server = {
		endpoint: "https://server.example/v1/chat/completions",
		format: "json_schema",
		allowPlaintextLan: false,
	} as const;
	const change = { configurationRevision: 3, model: null, server };
	const notices = Array.from({ length: 32 }, () => "n".repeat(256));
	const results = [
		savedInstance(),
		{ outcome: "limit" },
		savedInstance(),
		{ outcome: "stale" },
		{ outcome: "invalid" },
		{ outcome: "removed", notices },
		{ outcome: "stale" },
	];
	const { client, requests } = clientWith((_request, index) => json(results[index]));
	const given = { ...newInstance(), server };
	const received = [
		await client.createAiInstance(newInstance()),
		await client.createAiInstance(given),
		await client.changeAiInstance(id(700), change),
		await client.changeAiInstance(id(700), { configurationRevision: 3 }),
		await client.changeAiInstance(id(700), change),
		await client.removeAiInstance(id(700)),
		await client.removeAiInstance(id(700)),
	];
	assert.deepEqual(received, results);
	const path = `${origin}/api/v1/ai/instances`;
	const bodies = [newInstance(), given, change, { configurationRevision: 3 }, change];
	for (const [index, request] of requests.entries()) {
		const sent = bodies[index];
		assert.deepEqual(
			[request.method, request.url],
			index < 2
				? ["POST", path]
				: sent
					? ["PUT", `${path}/${id(700)}`]
					: ["POST", `${path}/${id(700)}/remove`],
		);
		assert.equal(request.headers.get("content-type"), sent ? "application/json" : null);
		assert.deepEqual(sent ? await request.json() : request.body, sent ?? null);
	}
	assert.equal(requests.length, results.length);
});

test("sends no provider change that is too large or isn't JSON, and none to a wrong id", async () => {
	const { client, requests } = clientWith(() => json(savedInstance()));
	const revision = { configurationRevision: 1 };
	for (const value of ["", "../notice", `${id(700)}/x`, 5 as unknown as string])
		for (const call of [
			() => client.changeAiInstance(value, revision),
			() => client.removeAiInstance(value),
		])
			await assert.rejects(call(), fixed("CLIENT_INVALID_REQUEST"));
	for (const model of ["m".repeat(4096), "\ud800", 1n as unknown as string])
		for (const call of [
			() => client.createAiInstance({ ...newInstance(), model }),
			() => client.changeAiInstance(id(700), { ...revision, model }),
		])
			await assert.rejects(call(), fixed("CLIENT_INVALID_REQUEST"));
	assert.equal(requests.length, 0);
});

test("refuses an answer to a provider change that contradicts itself or the request", async () => {
	const saved = savedInstance();
	for (const value of [
		null,
		[],
		{},
		{ outcome: "saved" },
		{ outcome: "removed" },
		{ outcome: "stale", instance: instance() },
		{ outcome: "saved", instance: { ...instance(), configurationRevision: 0 } },
		{ outcome: "saved", instance: { ...instance(), DYTEST: true } },
		{ ...saved, notices: [] },
		instance(),
	])
		for (const operation of [
			(client: Client) => client.createAiInstance(newInstance()),
			(client: Client) => client.changeAiInstance(id(700), { configurationRevision: 1 }),
		])
			await assert.rejects(
				operation(clientWith(() => json(value)).client),
				fixed("CLIENT_INVALID_RESPONSE"),
				JSON.stringify(value),
			);
	await assert.rejects(
		clientWith(() => json(saved)).client.changeAiInstance(id(701), { configurationRevision: 1 }),
		fixed("CLIENT_INVALID_RESPONSE"),
	);
	for (const value of [
		null,
		{},
		{ outcome: "removed" },
		{ outcome: "saved" },
		{ outcome: "stale", notices: [] },
		{ outcome: "removed", notices: [""] },
		{ outcome: "removed", notices: [1] },
		{ outcome: "removed", notices: ["n".repeat(257)] },
		{ outcome: "removed", notices: Array.from({ length: 33 }, () => "n") },
		{ outcome: "removed", notices: {} },
		{ outcome: "removed", notices: [], instance: instance() },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.removeAiInstance(id(700)),
			fixed("CLIENT_INVALID_RESPONSE"),
			JSON.stringify(value),
		);
});

test("refuses a scheduled send whose parts disagree or could mislead", async () => {
	type Send = ReturnType<typeof send>;
	const changes: ((value: Send) => unknown)[] = [
		({ summary }) => Object.assign(summary, { outboxId: id(501) }),
		({ summary }) => Object.assign(summary, { accountId: id(101) }),
		({ summary }) => Object.assign(summary, { alias: "Not an alias" }),
		({ summary }) => Object.assign(summary, { subject: "DYTEST" }),
		({ summary }) => Object.assign(summary, { deliverBy: notBefore + 3_600_000 }),
		({ summary }) => Object.assign(summary, { destination: "a\nb" }),
		({ summary }) => Object.assign(summary, { destination: "a\u202eb" }),
		({ summary }) => Object.assign(summary, { destination: "\ud800" }),
		({ summary }) => Object.assign(summary, { destination: "\u00e9".repeat(257) }),
		({ summary }) => Object.assign(summary, { destinationTruncated: 0 }),
		({ summary }) => Object.assign(summary, { moreRecipients: -1 }),
		({ summary }) => Object.assign(summary, { moreRecipients: 1.5 }),
		({ summary }) => Object.assign(summary, { moreRecipients: 300 }),
		({ summary }) => Object.assign(summary, { schedule: { kind: "now" } }),
		({ summary: { schedule } }) => Object.assign(schedule, { kind: "now" }),
		({ summary: { schedule } }) => Object.assign(schedule, { notBefore: notBefore + 60_000 }),
		({ summary: { schedule } }) => Object.assign(schedule, { latenessSec: 901 }),
		({ summary: { schedule } }) => Object.assign(schedule, { latenessSec: 3600 }),
		({ summary: { schedule } }) => Object.assign(schedule, { localWallTime: "tomorrow" }),
		({ summary: { schedule } }) => Object.assign(schedule, { zone: "../UTC" }),
		({ summary: { schedule } }) => Object.assign(schedule, { holdIfNewInbound: "yes" }),
		({ item }) => Object.assign(item, { notBefore: null, deliverBy: null }),
		({ item }) => Object.assign(item, { deliverBy: notBefore }),
		({ item }) => Object.assign(item, { stateReason: "missed" }),
		(value) => Object.assign(value, { inConversation: null }),
		(value) => Object.assign(value, { accountMode: "paused" }),
		({ hold }) => Object.assign(hold, { kind: "DYTEST" }),
		({ hold }) => Object.assign(hold, { since: -1 }),
	];
	for (const change of changes) {
		const page = sendPage();
		change(page.sends[0] as Send);
		await assert.rejects(
			clientWith(() => json(page)).client.pageScheduledSends(),
			fixed("CLIENT_INVALID_RESPONSE"),
			String(change),
		);
	}
	for (const change of [
		{ sends: Array.from({ length: 51 }, () => send()) },
		{ sends: {} },
		{ nextId: "next" },
		{ holdsKnown: null },
		{ scheduling: { mode: "cloud", scheduler: "running", syncPaused: false } },
		{ scheduling: { mode: "sidecar", scheduler: "paused", syncPaused: false } },
		{ DYTEST: true },
	])
		await assert.rejects(
			clientWith(() => json({ ...sendPage(), ...change })).client.pageScheduledSends(),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
});

test("refuses a cancellation or notice answer that contradicts itself or the request", async () => {
	for (const value of [
		{ ...cancelled, outboxId: id(501) },
		{ ...cancelled, state: "SCHEDULED" },
		{ ...cancelled, outcome: "unchanged", state: "SCHEDULED" },
		{ ...cancelled, outcome: "unchanged", state: "APPROVED" },
		{ ...cancelled, outcome: "done" },
		{ ...cancelled, stateReason: "missed" },
		{ ...cancelled, outcome: "unchanged", state: "NEEDS_REAPPROVAL" },
		{ ...cancelled, state: "STOPPED" },
		{ ...cancelled, sent: false },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.cancelOutboxItem(outboxId),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	for (const value of [
		{},
		{ acknowledgedAt: "1" },
		{ acknowledgedAt: -1 },
		{ acknowledgedAt: 1.5 },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.getSchedulingNotice(),
			fixed("CLIENT_INVALID_RESPONSE"),
		);
	await assert.rejects(
		clientWith(() => json({ acknowledgedAt: null })).client.acknowledgeSchedulingNotice(),
		fixed("CLIENT_INVALID_RESPONSE"),
	);
});

const draftId = id(400);
const conversationId = id(500);
const proposalId = id(600);
const email = (body = "DYTEST body") => ({
	channel: "email",
	to: ["dytest-one@example.invalid"],
	cc: [],
	bcc: [],
	subject: "DYTEST subject",
	body,
	attachments: [],
});
const revision = (rev = 2, body?: string, draft = draftId) => ({
	draftId: draft,
	rev,
	author: { kind: "owner", id: id(200) },
	content: email(body),
	contentSha256: "0".repeat(64),
	flags: [],
	createdAt: 2,
});
const header = (rev = 2, draft = draftId, conversation = conversationId) => ({
	id: draft,
	accountId,
	conversationId: conversation,
	rev,
	state: "open",
	createdAt: 1,
	updatedAt: 2,
});
const current = (rev = 2, body?: string, draft = draftId) => ({
	draft: header(rev, draft),
	revision: revision(rev, body, draft),
});
const item = (sequence = 600, account = accountId) => ({
	id: id(sequence),
	accountId: account,
	draftId,
	rev: 2,
	proposedBy: { kind: "owner", id: id(200) },
	contentHash: "0".repeat(64),
	flagsHash: "0".repeat(64),
	notBefore: null,
	deliverBy: null,
	requiredApprovals: 1,
	createdAt: 1,
	updatedAt: 1,
	state: "PENDING_APPROVAL",
	stateReason: null,
});
const save = { expectedRev: 1, content: email() };
const messageId = id(700);
const reply = { mode: "reply-all" };
const discard = { expectedRev: 2 };
const inState = (state: string, rev = 2) => ({
	...current(rev),
	draft: { ...header(rev), state },
});
const started = (value: unknown, outcome = "created", message = messageId) => ({
	outcome,
	messageId: message,
	current: value,
});
/** A new, empty reply, except for what is given. */
const newReply = (part: { draft?: object; revision?: object; content?: object } = {}) => {
	const { draft, revision } = current(1, "");
	const content = { ...revision.content, ...part.content };
	return {
		draft: { ...draft, ...part.draft },
		revision: { ...revision, content, ...part.revision },
	};
};
const at = {
	kind: "at",
	notBefore: 1_798_819_200_000,
	zone: "Etc/UTC",
	localWallTime: "2027-01-01T16:00+00:00",
	latenessSec: 900,
	holdIfNewInbound: true,
};
const sendRequest = { expectedRev: 2, schedule: at };

test("asks for drafts and proposals with the documented methods, paths and queries", async () => {
	const list = { conversationId, drafts: [header()] };
	const first = { draftId, revisions: [revision(1), revision(2)], nextAfterRev: 2 };
	const next = { draftId, revisions: [revision(3)], nextAfterRev: null };
	const page = { accountId, items: [item(601), item(600)], nextBefore: proposalId };
	const older = { accountId, items: [item(599)], nextBefore: null };
	const stored = { outcome: "saved", current: current() };
	const calls: readonly [Operation, unknown, string, string, unknown?][] = [
		[
			(client) => client.listConversationDrafts(conversationId),
			list,
			"GET",
			`drafts?conversationId=${conversationId}`,
		],
		[(client) => client.getCurrentDraft(draftId), current(), "GET", `drafts/${draftId}`],
		[(client) => client.pageDraftRevisions(draftId), first, "GET", `drafts/${draftId}/revisions`],
		[
			(client) => client.pageDraftRevisions(draftId, 2),
			next,
			"GET",
			`drafts/${draftId}/revisions?afterRev=2`,
		],
		[
			(client) => client.saveDraftRevision(draftId, save),
			stored,
			"POST",
			`drafts/${draftId}/revisions`,
			save,
		],
		[
			(client) => client.requestDraftSend(draftId, sendRequest),
			{ kind: "waiting", item: item() },
			"POST",
			`drafts/${draftId}/send-requests`,
			sendRequest,
		],
		[(client) => client.pageOutboxItems(accountId), page, "GET", `outbox?accountId=${accountId}`],
		[
			(client) => client.pageOutboxItems(accountId, proposalId),
			older,
			"GET",
			`outbox?accountId=${accountId}&before=${proposalId}`,
		],
		[(client) => client.getOutboxItem(proposalId), item(), "GET", `outbox/${proposalId}`],
	];
	for (const [operation, value, method, target, body] of calls) {
		const fixture = clientWith(() => json(value));
		assert.deepEqual(await operation(fixture.client), value);
		const [request] = fixture.requests;
		assert.equal(fixture.requests.length, 1);
		assert.equal(request?.method, method);
		assert.equal(request?.url, `${origin}/api/v1/${target}`);
		assert.equal(
			request?.headers.get("content-type"),
			method === "POST" ? "application/json" : null,
		);
		if (method === "POST") assert.deepEqual(await request?.json(), body);
	}
});

test("starts a reply and discards a draft, and reports each outcome", async () => {
	const start: Operation = (client) => client.startReplyDraft(messageId, reply);
	const end: Operation = (client) => client.discardDraft(draftId, discard);
	const replies = `messages/${messageId}/drafts`;
	const copied = newReply({ content: { to: [], cc: ["dytest-two@example.invalid"] } });
	const answers: readonly [Operation, unknown, unknown, string][] = [
		[start, started(newReply()), reply, replies],
		[start, started(copied), reply, replies],
		[start, started(current(4), "existing"), reply, replies],
		[start, { outcome: "refused", messageId, reason: "NO_RECIPIENTS" }, reply, replies],
		[
			end,
			{ outcome: "discarded", current: inState("discarded") },
			discard,
			`drafts/${draftId}/discard`,
		],
		[end, { outcome: "conflict", current: current(3) }, discard, `drafts/${draftId}/discard`],
		[end, { outcome: "conflict", current: inState("sent") }, discard, `drafts/${draftId}/discard`],
		[
			end,
			{ outcome: "locked", reason: "PENDING_APPROVAL", current: current() },
			discard,
			`drafts/${draftId}/discard`,
		],
	];
	for (const [operation, value, sent, target] of answers) {
		const fixture = clientWith(() => json(value));
		assert.deepEqual(await operation(fixture.client), value);
		const [request] = fixture.requests;
		assert.equal(fixture.requests.length, 1);
		assert.equal(request?.method, "POST");
		assert.equal(request?.url, `${origin}/api/v1/${target}`);
		assert.equal(request?.headers.get("content-type"), "application/json");
		assert.deepEqual(await request?.json(), sent);
	}
});

test("takes an answer only if it belongs to what was asked", async () => {
	const saved = (value: unknown, outcome = "saved") => ({ outcome, current: value });
	const cases: readonly [Operation, unknown][] = [
		[
			(client) => client.listConversationDrafts(conversationId),
			{ conversationId: id(501), drafts: [] },
		],
		[
			(client) => client.listConversationDrafts(conversationId),
			{ conversationId, drafts: [header(2, draftId, id(501))] },
		],
		[(client) => client.getCurrentDraft(draftId), current(2, undefined, id(401))],
		[(client) => client.getCurrentDraft(draftId), { draft: header(3), revision: revision(2) }],
		[
			(client) => client.pageDraftRevisions(draftId),
			{ draftId: id(401), revisions: [], nextAfterRev: null },
		],
		[
			(client) => client.pageDraftRevisions(draftId, 2),
			{ draftId, revisions: [revision(2)], nextAfterRev: null },
		],
		[
			(client) => client.pageDraftRevisions(draftId),
			{ draftId, revisions: [revision(2)], nextAfterRev: null },
		],
		[
			(client) => client.saveDraftRevision(draftId, save),
			saved(current(2, undefined, id(401)), "conflict"),
		],
		[(client) => client.saveDraftRevision(draftId, save), saved(current(2, "DYTEST other"))],
		[(client) => client.saveDraftRevision(draftId, save), saved(current(3))],
		[(client) => client.saveDraftRevision(draftId, save), saved(current(), "sent")],
		...[
			{ kind: "waiting", item: { ...item(), draftId: id(401) } },
			{ kind: "waiting", item: { ...item(), rev: 1 } },
			{ kind: "waiting", item: { ...item(), state: "REJECTED" } },
			{ kind: "conflict", current: current(3, undefined, id(401)) },
			{ kind: "refused" },
			{ kind: "refused", reason: null },
			{ kind: "refused", reason: "" },
			{ kind: "refused", reason: "Not a code" },
			{ kind: "refused", reason: "X".repeat(65) },
			{ kind: "refused", reason: "UNAVAILABLE", item: item() },
		].map((value): [Operation, unknown] => [
			(client) => client.requestDraftSend(draftId, sendRequest),
			value,
		]),
		[
			(client) => client.startReplyDraft(messageId, reply),
			started(inState("discarded"), "existing"),
		],
		[
			(client) => client.startReplyDraft(messageId, reply),
			{ outcome: "refused", messageId, reason: "DYTEST" },
		],
		[
			(client) => client.discardDraft(draftId, discard),
			saved(current(3, undefined, id(401)), "conflict"),
		],
		[
			(client) => client.discardDraft(draftId, discard),
			saved(inState("discarded", 3), "discarded"),
		],
		[(client) => client.discardDraft(draftId, discard), saved(current(), "discarded")],
		[(client) => client.discardDraft(draftId, discard), saved(current(), "locked")],
		[
			(client) => client.pageOutboxItems(accountId),
			{ accountId: id(101), items: [], nextBefore: null },
		],
		[
			(client) => client.pageOutboxItems(accountId),
			{ accountId, items: [item(600, id(101))], nextBefore: null },
		],
		[
			(client) => client.pageOutboxItems(accountId, proposalId),
			{ accountId, items: [item(600)], nextBefore: null },
		],
		[(client) => client.getOutboxItem(proposalId), item(601)],
		[(client) => client.getOutboxItem(proposalId), { ...item(), stateReason: "missed" }],
	];
	for (const [index, [operation, value]] of cases.entries())
		await assert.rejects(
			operation(clientWith(() => json(value)).client),
			fixed("CLIENT_INVALID_RESPONSE"),
			String(index),
		);
});

test("takes the answer to a start only for the message that was asked for", async () => {
	const other = id(701);
	for (const [name, value] of Object.entries({
		"a new reply to another message": started(newReply(), "created", other),
		"an open reply to another message": started(current(4), "existing", other),
		"a refusal for another message": {
			outcome: "refused",
			messageId: other,
			reason: "NO_RECIPIENTS",
		},
		"no message": { outcome: "created", current: newReply() },
	}))
		await assert.rejects(
			clientWith(() => json(value)).client.startReplyDraft(messageId, reply),
			fixed("CLIENT_INVALID_RESPONSE"),
			name,
		);
});

test("takes only an empty email of the owner for a new reply", async () => {
	const answer = (value: unknown, outcome: string) =>
		clientWith(() => json(started(value, outcome))).client.startReplyDraft(messageId, reply);
	const chat = { channel: "chat", threadTs: null, broadcast: false, body: "" };
	for (const [name, value] of Object.entries({
		"no conversation": newReply({ draft: { conversationId: null } }),
		"a chat message": newReply({ revision: { content: chat } }),
	}))
		for (const outcome of ["created", "existing"])
			await assert.rejects(
				answer(value, outcome),
				fixed("CLIENT_INVALID_RESPONSE"),
				`${name}, ${outcome}`,
			);
	const file = {
		blobId: id(800),
		filename: "DYTEST-plan.txt",
		contentType: "text/plain",
		size: 12,
		sha256: "0".repeat(64),
	};
	for (const [name, value] of Object.entries({
		"a later revision": current(2, ""),
		"a text": current(1),
		"a file": newReply({ content: { attachments: [file] } }),
		"no recipient": newReply({ content: { to: [] } }),
		"another author": newReply({ revision: { author: { kind: "ai", id: id(300) } } }),
	})) {
		await assert.rejects(answer(value, "created"), fixed("CLIENT_INVALID_RESPONSE"), name);
		// An open one can be all of this, because somebody may have worked on it.
		assert.equal((await answer(value, "existing")).outcome, "existing", name);
	}
});

test("reports each outcome of a save with the draft that the hub holds", async () => {
	for (const value of [
		{ outcome: "saved", current: current(1) },
		{ outcome: "saved", current: current(2) },
		{ outcome: "conflict", current: current(7, "DYTEST from another window") },
		{ outcome: "locked", current: current(1, "DYTEST approved") },
	])
		assert.deepEqual(
			await clientWith(() => json(value)).client.saveDraftRevision(draftId, save),
			value,
		);
	// The hub stores a body in NFC with LF line ends, so that is what the client sends and expects.
	const stored = "Caf\u00e9\nnext\nlast";
	const fixture = clientWith(() => json({ outcome: "saved", current: current(2, stored) }));
	const written = { expectedRev: 1, content: email("Cafe\u0301\r\nnext\rlast") };
	await fixture.client.saveDraftRevision(draftId, written);
	const sent = (await fixture.requests[0]?.json()) as typeof written;
	assert.equal(sent.content.body, stored);
	assert.equal(written.content.body, "Cafe\u0301\r\nnext\rlast");
});

test("reports each answer to a send request", async () => {
	for (const value of [
		{ kind: "waiting", item: item() },
		{ kind: "conflict", current: current(3) },
		{ kind: "conflict", current: { ...current(), draft: { ...header(), state: "sent" } } },
		{ kind: "refused", reason: "SCHEDULE_LIMIT" },
		// From a newer hub: it stays a refusal, not an answer that nobody can read.
		{ kind: "refused", reason: "DYTEST_LATER" },
	])
		assert.deepEqual(
			await clientWith(() => json(value)).client.requestDraftSend(draftId, sendRequest),
			value,
		);
	// A conflict brings the whole draft, so its answer may be as long as every other one with a draft.
	const long = (bytes: number) =>
		clientWith(
			() =>
				new Response(JSON.stringify({ kind: "conflict", current: current(3) }).padEnd(bytes), {
					headers: { "content-type": "application/json" },
				}),
		).client.requestDraftSend(draftId, sendRequest);
	assert.equal((await long(2_162_688)).kind, "conflict");
	await assert.rejects(long(2_162_689), fixed("CLIENT_INVALID_RESPONSE"));
	const fixture = clientWith(() => json({ kind: "waiting", item: item() }));
	const now = { expectedRev: 2, schedule: { kind: "now" } };
	await fixture.client.requestDraftSend(draftId, now);
	assert.deepEqual(await fixture.requests[0]?.json(), now);
});

test("refuses a draft or proposal request that the hub would refuse, before sending it", async () => {
	const fixture = clientWith(() => {
		throw new Error("DYTEST should not fetch");
	});
	const { client } = fixture;
	const operations: Operation[] = [];
	for (const invalid of ["../DYTEST", `${draftId}\n`, "", "01arz3ndektsv4rrffq69g5fav"])
		operations.push(
			() => client.listConversationDrafts(invalid),
			() => client.getCurrentDraft(invalid),
			() => client.pageDraftRevisions(invalid),
			() => client.saveDraftRevision(invalid, save),
			() => client.startReplyDraft(invalid, reply),
			() => client.discardDraft(invalid, discard),
			() => client.requestDraftSend(invalid, sendRequest),
			() => client.pageOutboxItems(invalid),
			() => client.pageOutboxItems(accountId, invalid),
			() => client.getOutboxItem(invalid),
		);
	for (const afterRev of [-1, 1.5, Number.NaN, "1"])
		operations.push(() => client.pageDraftRevisions(draftId, afterRev as number));
	const { attachments: _, ...incomplete } = email();
	for (const value of [
		undefined,
		{ content: email() },
		{ ...save, expectedRev: 0 },
		{ ...save, content: null },
		{ ...save, content: incomplete },
		{ ...save, content: { ...email(), flags: [] } },
		{ ...save, content: email("DYTEST \ud800") },
		{ ...save, content: email("x".repeat(100_001)) },
	])
		operations.push(() => client.saveDraftRevision(draftId, value));
	for (const value of [undefined, null, "reply", {}, { mode: "forward" }, { ...reply, to: [] }])
		operations.push(() => client.startReplyDraft(messageId, value));
	for (const value of [undefined, {}, { expectedRev: 0 }, { expectedRev: "2" }, save])
		operations.push(() => client.discardDraft(draftId, value));
	for (const value of [
		undefined,
		{ expectedRev: 2 },
		{ ...sendRequest, expectedRev: 0 },
		{ ...sendRequest, to: ["dytest-other@example.invalid"] },
		{ ...sendRequest, schedule: "now" },
		{ ...sendRequest, schedule: { kind: "now", notBefore: 1 } },
		{ ...sendRequest, schedule: { ...at, latenessSec: 1 } },
	])
		operations.push(() => client.requestDraftSend(draftId, value));
	for (const [index, operation] of operations.entries())
		await assert.rejects(operation(client), fixed("CLIENT_INVALID_REQUEST"), String(index));
	assert.equal(fixture.requests.length, 0);
});

test("accepts the documented errors of the draft and outbox operations only", async () => {
	const operations: readonly [Operation, boolean][] = [
		[(client) => client.listConversationDrafts(conversationId), false],
		[(client) => client.getCurrentDraft(draftId), true],
		[(client) => client.pageDraftRevisions(draftId), true],
		[(client) => client.saveDraftRevision(draftId, save), true],
		[(client) => client.startReplyDraft(messageId, reply), true],
		[(client) => client.discardDraft(draftId, discard), true],
		[(client) => client.requestDraftSend(draftId, sendRequest), true],
		[(client) => client.pageOutboxItems(accountId), true],
		[(client) => client.getOutboxItem(proposalId), true],
	];
	for (const [operation, permitsNotFound] of operations) {
		for (const [status, code] of [
			[400, "INVALID_REQUEST"],
			[403, "FORBIDDEN"],
			[503, "UNAVAILABLE"],
		] as const)
			await assert.rejects(operation(clientWith(() => json({ code }, status)).client), fixed(code));
		await assert.rejects(
			operation(clientWith(() => json({ code: "NOT_FOUND" }, 404)).client),
			fixed(permitsNotFound ? "NOT_FOUND" : "CLIENT_INVALID_RESPONSE"),
		);
	}
});

const runId = id(700);
const running = {
	id: runId,
	draftId,
	accountId,
	instanceId: id(701),
	state: "RUNNING",
	reason: null,
	destination: null,
	model: "dytest-model:1",
	tokens: null,
	draftRev: null,
	ownerNotes: null,
	questions: [],
	omittedMessages: null,
	truncatedCharacters: null,
	retryAt: null,
	startedAt: 1_800_000_000_000,
	finishedAt: null,
};
const succeeded = {
	...running,
	state: "SUCCEEDED",
	destination: "local",
	tokens: { input: null, output: 12 },
	draftRev: 3,
	ownerNotes: "DYTEST check the date",
	questions: ["DYTEST which day?"],
	omittedMessages: 2,
	truncatedCharacters: 0,
	finishedAt: 1_800_000_001_000,
};
const failed = {
	...running,
	state: "FAILED",
	reason: "RATE_LIMITED",
	retryAt: 1_800_000_060_000,
	finishedAt: 1_800_000_001_000,
};
const stopped = {
	...running,
	state: "CANCELLED",
	reason: "CANCELLED",
	finishedAt: 1_800_000_001_000,
};
const ask = { draftId, expectedRev: 2, instruction: "DYTEST say yes", routingRevision: 4 };

test("asks for a draft, reads the run and stops it", async () => {
	const started = { outcome: "started", refusal: null, run: running };
	const calls: readonly [Operation, unknown, string, string, string | null][] = [
		[
			(client) => client.askForDraft(ask),
			started,
			"POST",
			"draft-runs",
			`{"draftId":"${draftId}","expectedRev":2,"instruction":"DYTEST say yes","routingRevision":4}`,
		],
		[
			(client) => client.askForDraft({ ...ask, routingRevision: null }),
			started,
			"POST",
			"draft-runs",
			`{"draftId":"${draftId}","expectedRev":2,"instruction":"DYTEST say yes","routingRevision":null}`,
		],
		[(client) => client.getDraftRun(runId), succeeded, "GET", `draft-runs/${runId}`, null],
		[(client) => client.stopDraftRun(runId), stopped, "POST", `draft-runs/${runId}/stop`, null],
	];
	for (const [operation, value, method, path, body] of calls) {
		const { client, requests } = clientWith(() => json(value));
		assert.deepEqual(await operation(client), value);
		const request = requests[0] as Request;
		assert.equal(request.method, method);
		assert.ok(request.url.endsWith(`/api/v1/${path}`), request.url);
		assert.equal(request.body === null ? null : await request.text(), body);
		assert.equal(request.headers.get("content-type"), body === null ? null : "application/json");
	}
	for (const value of [running, succeeded, failed, { ...failed, draftId: id(401) }, stopped])
		assert.deepEqual(await clientWith(() => json(value)).client.getDraftRun(runId), value);
	for (const value of [
		{ outcome: "refused", refusal: "CONSENT_MISSING", run: null },
		{ outcome: "busy", refusal: null, run: running },
		{ outcome: "busy", refusal: null, run: null },
		{ outcome: "conflict", refusal: null, run: null },
		{ outcome: "locked", refusal: null, run: null },
		{ outcome: "syncing", refusal: null, run: null },
		{ outcome: "incomplete", refusal: null, run: null },
		{ outcome: "unreadable", refusal: null, run: null },
	])
		assert.deepEqual(await clientWith(() => json(value)).client.askForDraft(ask), value);
});

test("takes a reason, a place and a refusal that only a newer hub knows", async () => {
	const later = { ...failed, reason: "DYTEST_LATER", destination: "dytest-later" };
	assert.deepEqual(await clientWith(() => json(later)).client.getDraftRun(runId), later);
	const refused = { outcome: "refused", refusal: "DYTEST_LATER", run: null };
	assert.deepEqual(await clientWith(() => json(refused)).client.askForDraft(ask), refused);
});

test("counts an instruction the way the hub does, and sends it as it was written", async () => {
	const started = { outcome: "started", refusal: null, run: running };
	for (const instruction of [
		"x".repeat(8000),
		"\u00e9".repeat(4000),
		"e\u0301".repeat(4000),
		"\r\n".repeat(8000),
	]) {
		const { client, requests } = clientWith(() => json(started));
		await client.askForDraft({ ...ask, instruction });
		assert.deepEqual(await (requests[0] as Request).json(), { ...ask, instruction });
	}
});

test("asks the hub nothing for an ask or a run id that it would refuse", async () => {
	const { client, requests } = clientWith(() => json(running));
	for (const value of [
		null,
		{ draftId, expectedRev: 2, routingRevision: 4 },
		{ draftId, expectedRev: 2, instruction: "DYTEST say yes" },
		{ ...ask, draftId: "draft" },
		{ ...ask, expectedRev: 0 },
		{ ...ask, expectedRev: 1.5 },
		{ ...ask, routingRevision: -1 },
		{ ...ask, routingRevision: "4" },
		{ ...ask, instruction: null },
		{ ...ask, instruction: "\ud800" },
		{ ...ask, instruction: "\u00e9".repeat(4001) },
		{ ...ask, instruction: "e\u0301".repeat(4001) },
		{ ...ask, instruction: "\u0001".repeat(8001) },
		{ ...ask, model: "DYTEST" },
	])
		await assert.rejects(client.askForDraft(value as never), fixed("CLIENT_INVALID_REQUEST"));
	await assert.rejects(client.getDraftRun("run"), fixed("CLIENT_INVALID_REQUEST"));
	await assert.rejects(client.stopDraftRun(`${runId}/stop`), fixed("CLIENT_INVALID_REQUEST"));
	assert.equal(requests.length, 0);
});

test("refuses a run or an answer to an ask that contradicts itself or the request", async () => {
	for (const value of [
		{ ...running, id: id(702) },
		{ ...running, prompt: "DYTEST" },
		{ ...running, state: "QUEUED" },
		{ ...running, reason: "REFUSED" },
		{ ...running, finishedAt: 1 },
		{ ...running, draftRev: 2 },
		{ ...running, ownerNotes: "" },
		{ ...running, questions: ["DYTEST"] },
		{ ...running, omittedMessages: 0 },
		{ ...running, destination: "https://example.invalid" },
		{ ...running, model: "DYTEST\nmodel" },
		{ ...running, instanceId: "instance" },
		{ ...succeeded, reason: "REFUSED" },
		{ ...succeeded, draftRev: null },
		{ ...succeeded, ownerNotes: null },
		{ ...succeeded, ownerNotes: "a".repeat(1001) },
		{ ...succeeded, questions: Array.from({ length: 6 }, () => "DYTEST") },
		{ ...succeeded, questions: ["a".repeat(301)] },
		{ ...succeeded, omittedMessages: null },
		{ ...succeeded, truncatedCharacters: -1 },
		{ ...succeeded, tokens: { input: null, output: null } },
		{ ...succeeded, tokens: { input: -1, output: 1 } },
		{ ...succeeded, finishedAt: null },
		{ ...failed, reason: null },
		{ ...failed, reason: "CANCELLED" },
		{ ...failed, reason: "<b>no</b>" },
		{ ...failed, retryAt: 1.5 },
		{ ...stopped, reason: "INTERRUPTED" },
	]) {
		const { client } = clientWith(() => json(value));
		const context = JSON.stringify(value);
		await assert.rejects(client.getDraftRun(runId), fixed("CLIENT_INVALID_RESPONSE"), context);
		await assert.rejects(client.stopDraftRun(runId), fixed("CLIENT_INVALID_RESPONSE"), context);
	}
	for (const value of [
		{ outcome: "started", refusal: null, run: null },
		{ outcome: "started", refusal: null, run: { ...running, draftId: id(401) } },
		{ outcome: "started", refusal: "DISABLED", run: running },
		{ outcome: "conflict", refusal: null, run: running },
		{ outcome: "syncing", refusal: null, run: running },
		{ outcome: "refused", refusal: null, run: null },
		{ outcome: "refused", refusal: "<b>no</b>", run: null },
		{ outcome: "refused", refusal: "DISABLED", run: running },
		{ outcome: "queued", refusal: null, run: null },
	])
		await assert.rejects(
			clientWith(() => json(value)).client.askForDraft(ask),
			fixed("CLIENT_INVALID_RESPONSE"),
			JSON.stringify(value),
		);
});
