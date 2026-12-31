// @vitest-environment node
import { createApiClient } from "@draftyak/client";
import type { EventFrame } from "@draftyak/protocol/device-api";
import {
	type ConversationPage,
	INBOX_RESPONSE_BYTES,
	type MessagePage,
} from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	DesktopOperation,
	DesktopReply,
	DesktopReview,
	KnownPage,
} from "../../src/desktop/desktop-bridge.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopHub,
	type DesktopPlatform,
	DesktopPlatformError,
} from "../../src/desktop/desktop-platform.ts";
import { createEventSession } from "../../src/platform/event-session.ts";
import { instanceStateReader } from "../../src/platform/instance-state.ts";
import { send, page as sendPage, ulid } from "../desktop-scheduling/sends-fixture.ts";
import {
	auditEvent,
	auditPage,
	conversation,
	cursor,
	device,
	devicePage,
	type FakeBridge,
	fakeBridge,
	id,
	mailbox,
	message,
	messageBody,
	type NativeStream,
	plugin,
	pluginList,
	reply,
	scheduling,
	settings,
	status,
} from "./desktop-fixtures.ts";

const SCHEDULED = `${DESKTOP_API_ORIGIN}/api/v1/scheduling/outbox`;
const signal = (): AbortSignal => new AbortController().signal;
const api = (platform: DesktopPlatform) =>
	createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
const account = { account: mailbox, generation: 1 };
const conversationPage: ConversationPage = {
	accountId: mailbox.id,
	conversations: [conversation(20)],
	nextBefore: cursor(20),
};
const messagePage: MessagePage = {
	conversationId: id(20),
	messages: [message(30, 20)],
	nextBefore: cursor(30),
};
const mail: Partial<Record<DesktopOperation, unknown>> = {
	pageConversations: conversationPage,
	pageMessages: messagePage,
	getMessageBody: messageBody(30, 20),
};
async function failure(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => "resolved",
		(error: unknown) =>
			error instanceof DesktopPlatformError && error.message === "Desktop request failed"
				? error.code
				: error,
	);
}
function streamAt(bridge: FakeBridge, index: number): NativeStream {
	const stream = bridge.streams[index];
	if (stream === undefined) throw new Error("DYTEST expected an open stream");
	return stream;
}

afterEach(() => vi.restoreAllMocks());

describe("desktop platform reads", () => {
	const reads: readonly [
		string,
		string | null,
		(hub: DesktopHub, at: AbortSignal) => Promise<unknown>,
		unknown,
	][] = [
		["status", null, (hub, at) => hub.status(at), status],
		["scheduling", null, (hub, at) => hub.scheduling(at), scheduling],
		["pageDevices", id(3), (hub, at) => hub.pageDevices(id(3), at), devicePage([device(4)])],
		["listPlugins", null, (hub, at) => hub.listPlugins(at), pluginList(plugin())],
		["pageAudit", id(9), (hub, at) => hub.pageAudit(id(9), at), auditPage([auditEvent(8)])],
	];

	it.each(reads)("asks for %s by name and id only", async (operation, asked, read, value) => {
		const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("DYTEST network"));
		const bridge = fakeBridge(() => reply(value));
		const platform = createDesktopPlatform(bridge);
		await expect(read(platform, signal())).resolves.toEqual(value);
		expect(bridge.calls.map(({ call }) => call)).toEqual([
			{ operation, id: asked, before: null, body: null },
		]);
		expect(fetch).not.toHaveBeenCalled();
		await platform.close();
	});

	it.each(reads)("refuses an answer to %s that breaks its contract", async (_name, _id, read) => {
		const bridge = fakeBridge(() => reply({ ...status, statement: "DYTEST-statement" }));
		const platform = createDesktopPlatform(bridge);
		expect(await failure(read(platform, signal()))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("refuses a position that is not an id before the native side sees it", async () => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		for (const position of ["", "../status", `${id(1)}\n`, "https://dytest.example.invalid"]) {
			expect(await failure(platform.pageDevices(position, signal()))).toBe("INVALID_REQUEST");
			expect(await failure(platform.pageAudit(position, signal()))).toBe("INVALID_REQUEST");
		}
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});

	const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
	const text = JSON.stringify(status);
	it.each<[string, () => unknown]>([
		["too large", () => ({ status: 200, body: bytes(text.padEnd(1025)) })],
		["empty", () => ({ status: 200, body: new Uint8Array() })],
		["not JSON", () => ({ status: 200, body: bytes("<html>") })],
		["not UTF-8", () => ({ status: 200, body: Uint8Array.of(0x22, 0xff, 0x22) })],
		["repeating a key", () => ({ status: 200, body: bytes(text.replace("{", '{"epoch":9,')) })],
		["a bodyless status", () => ({ status: 200 })],
		["text instead of bytes", () => ({ status: 200, body: text })],
		["an unknown status", () => ({ status: 200.5, body: bytes(text) })],
		["a redirect", () => ({ status: 302, body: bytes('{"code":"FOUND"}') })],
		["a mismatched code", () => ({ status: 403, body: bytes('{"code":"NOT_FOUND"}') })],
		["a detailed failure", () => ({ status: 503, body: bytes('{"code":"UNAVAILABLE","at":1}') })],
		["nothing", () => undefined],
		[
			"a throwing getter",
			() => ({
				get status(): number {
					throw new Error("DYTEST-private");
				},
			}),
		],
	])("refuses a reply that is %s", async (_name, make) => {
		const bridge = fakeBridge(() => make() as DesktopReply);
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.status(signal()))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("reads the reply once and keeps its own copy", async () => {
		const body = bytes(text);
		let reads = 0;
		const bridge = fakeBridge(
			() =>
				({
					status: 200,
					get body() {
						reads += 1;
						return reads === 1 ? body : bytes("null");
					},
				}) as DesktopReply,
		);
		const platform = createDesktopPlatform(bridge);
		const answer = platform.status(signal());
		await expect(answer).resolves.toEqual(status);
		body.fill(0);
		await expect(answer).resolves.toEqual(status);
		expect(reads).toBe(1);
		await platform.close();
	});

	it.each([
		[400, "INVALID_REQUEST"],
		[403, "FORBIDDEN"],
		[404, "NOT_FOUND"],
		[503, "UNAVAILABLE"],
	])("reports a %i answer as %s", async (code, name) => {
		const bridge = fakeBridge(() => reply({ code: name }, code));
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.listPlugins(signal()))).toBe(name);
		await platform.close();
	});

	it("hides native errors behind one fixed failure", async () => {
		const bridge = fakeBridge(() => {
			throw new Error("DYTEST-private-native-path");
		});
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.status(signal()))).toBe("UNAVAILABLE");
		await platform.close();
	});

	it("drops an answer that arrives after its caller stopped, once the call has ended", async () => {
		const answered = Promise.withResolvers<DesktopReply>();
		const bridge = fakeBridge(() => answered.promise);
		const platform = createDesktopPlatform(bridge);
		const caller = new AbortController();
		let outcome: unknown;
		const work = failure(platform.status(caller.signal)).then((value) => {
			outcome = value;
		});
		caller.abort();
		await Promise.resolve();
		expect(bridge.calls[0]?.signal.aborted).toBe(true);
		expect(outcome).toBeUndefined();
		answered.resolve(reply(status));
		await work;
		expect(outcome).toBe("UNAVAILABLE");
		expect(await failure(platform.status(caller.signal))).toBe("UNAVAILABLE");
		expect(bridge.calls).toHaveLength(1);
		await platform.close();
	});
});

describe("the typed client over the desktop platform", () => {
	it("sends its settings and account requests as named operations", async () => {
		const page = { accounts: [account], nextId: null };
		const bridge = fakeBridge(({ operation }) =>
			reply(operation === "pageAccounts" ? page : operation === "getAccount" ? account : settings),
		);
		const platform = createDesktopPlatform(bridge);
		const client = api(platform);
		await expect(client.getOwnerSettings()).resolves.toEqual(settings);
		await expect(client.putOwnerSettings(settings)).resolves.toEqual(settings);
		await expect(client.pageAccounts()).resolves.toEqual(page);
		await expect(client.pageAccounts(id(6))).resolves.toEqual(page);
		await expect(client.getAccount(id(7))).resolves.toEqual(account);
		const calls = bridge.calls.map(({ call }) => call);
		expect(calls.map(({ operation, id: asked }) => [operation, asked])).toEqual([
			["getOwnerSettings", null],
			["putOwnerSettings", null],
			["pageAccounts", null],
			["pageAccounts", id(6)],
			["getAccount", id(7)],
		]);
		const saved = calls[1]?.body;
		expect(saved && JSON.parse(new TextDecoder().decode(saved))).toEqual(settings);
		expect(calls.filter(({ body }) => body !== null)).toHaveLength(1);
		await platform.close();
	});

	it("reads the owner's AI instances by name alone", async () => {
		const instance = {
			id: id(11),
			name: "DYTEST cloud",
			pluginId: "dytest-ai",
			profile: "messages-v1",
			endpoint: "https://dytest-provider.example.invalid/v1/messages",
			model: "dytest-model",
			training: "no-train",
			configurationRevision: 1,
			state: "enabled",
			destination: "cloud",
		};
		const bridge = fakeBridge(() => reply({ instances: [instance] }));
		const platform = createDesktopPlatform(bridge);
		await expect(api(platform).listAiInstances()).resolves.toEqual({ instances: [instance] });
		expect(bridge.calls.map(({ call }) => call)).toEqual([
			{ operation: "listAiInstances", id: null, before: null, body: null },
		]);
		await platform.close();
	});

	it("reads an AI instance's state by name and id", async () => {
		const state = { dytest: "DYTEST state" };
		const bridge = fakeBridge(() => reply(state));
		const platform = createDesktopPlatform(bridge);
		const read = instanceStateReader(platform, new URL(DESKTOP_API_ORIGIN));
		await expect(read(id(11), signal())).resolves.toEqual(state);
		expect(bridge.calls.map(({ call }) => call)).toEqual([
			{ operation: "getAiInstanceState", id: id(11), before: null, body: null },
		]);
		bridge.answer = () => reply("x".repeat(4096));
		expect(await failure(read(id(11), signal()))).toBe("INVALID_RESPONSE");
		await platform.close();
	});

	it("sends its mail requests as named operations with an id and a cursor", async () => {
		const bridge = fakeBridge(({ operation }) => reply(mail[operation]));
		const platform = createDesktopPlatform(bridge);
		const client = api(platform);
		await expect(client.pageConversations(id(7))).resolves.toEqual(conversationPage);
		await expect(client.pageConversations(id(7), cursor(21))).resolves.toEqual(conversationPage);
		await expect(client.pageMessages(id(20))).resolves.toEqual(messagePage);
		await expect(client.pageMessages(id(20), cursor(31))).resolves.toEqual(messagePage);
		await expect(client.getMessageBody(id(30))).resolves.toEqual(mail.getMessageBody);
		expect(bridge.calls.map(({ call }) => call)).toEqual([
			{ operation: "pageConversations", id: id(7), before: null, body: null },
			{ operation: "pageConversations", id: id(7), before: cursor(21), body: null },
			{ operation: "pageMessages", id: id(20), before: null, body: null },
			{ operation: "pageMessages", id: id(20), before: cursor(31), body: null },
			{ operation: "getMessageBody", id: id(30), before: null, body: null },
		]);
		await platform.close();
	});

	it("gives the client no mail of another account, conversation or message", async () => {
		const bridge = fakeBridge(({ operation }) => reply(mail[operation]));
		const platform = createDesktopPlatform(bridge);
		const client = api(platform);
		for (const read of [
			() => client.pageConversations(id(8)),
			() => client.pageMessages(id(21)),
			() => client.getMessageBody(id(31)),
		])
			await expect(read()).rejects.toMatchObject({ code: "CLIENT_INVALID_RESPONSE" });
		await platform.close();
	});

	it.each([
		["pageConversations", `/api/v1/conversations?accountId=${id(7)}`],
		["pageMessages", `/api/v1/conversations/${id(20)}/messages`],
		["getMessageBody", `/api/v1/messages/${id(30)}/body`],
	])("takes an answer to %s up to the hub's own limit", async (operation, path) => {
		const size = { bytes: INBOX_RESPONSE_BYTES };
		const bridge = fakeBridge(() => ({ status: 200, body: new Uint8Array(size.bytes).fill(0x20) }));
		const platform = createDesktopPlatform(bridge);
		const ask = () => platform.fetch(new Request(`${DESKTOP_API_ORIGIN}${path}`));
		expect((await (await ask()).arrayBuffer()).byteLength).toBe(INBOX_RESPONSE_BYTES);
		size.bytes += 1;
		expect(await failure(ask())).toBe("INVALID_RESPONSE");
		expect(bridge.calls.map(({ call }) => call.operation)).toEqual([operation, operation]);
		await platform.close();
	});

	it("sends its scheduling requests as named operations without a body", async () => {
		const notice = { acknowledgedAt: 7 };
		const sends = sendPage([send(4)], { nextId: ulid(4) });
		const cancelled = { outboxId: ulid(4), outcome: "cancelled", state: "CANCELLED" } as const;
		const bridge = fakeBridge(({ operation }) =>
			reply(
				operation === "pageScheduledSends"
					? sends
					: operation === "cancelOutboxItem"
						? { ...cancelled, stateReason: null }
						: notice,
			),
		);
		const platform = createDesktopPlatform(bridge);
		const client = api(platform);
		await expect(client.getSchedulingNotice()).resolves.toEqual(notice);
		await expect(client.acknowledgeSchedulingNotice()).resolves.toEqual(notice);
		await expect(client.pageScheduledSends()).resolves.toEqual(sends);
		await expect(client.pageScheduledSends(ulid(4))).resolves.toEqual(sends);
		await expect(client.cancelOutboxItem(ulid(4))).resolves.toMatchObject(cancelled);
		expect(bridge.calls.map(({ call }) => call)).toEqual([
			{ operation: "getSchedulingNotice", id: null, before: null, body: null },
			{ operation: "acknowledgeSchedulingNotice", id: null, before: null, body: null },
			{ operation: "pageScheduledSends", id: null, before: null, body: null },
			{ operation: "pageScheduledSends", id: ulid(4), before: null, body: null },
			{ operation: "cancelOutboxItem", id: ulid(4), before: null, body: null },
		]);
		await platform.close();
	});

	it.each([
		["getSchedulingNotice", "GET", "/scheduling/notice", 4096],
		["acknowledgeSchedulingNotice", "PUT", "/scheduling/notice", 4096],
		["pageScheduledSends", "GET", "/scheduling/outbox", 262_144],
		["cancelOutboxItem", "POST", `/scheduling/outbox/${id(5)}/cancel`, 4096],
		["listAiInstances", "GET", "/ai/instances", 131_072],
	])("takes no more than the hub may answer to %s", async (operation, method, path, limit) => {
		let size = limit;
		const bridge = fakeBridge(() => ({ status: 200, body: new Uint8Array(size) }));
		const platform = createDesktopPlatform(bridge);
		const ask = () =>
			platform.fetch(new Request(`${DESKTOP_API_ORIGIN}/api/v1${path}`, { method }));
		expect((await (await ask()).arrayBuffer()).byteLength).toBe(limit);
		size += 1;
		expect(await failure(ask())).toBe("INVALID_RESPONSE");
		expect(bridge.calls.map(({ call }) => call.operation)).toEqual([operation, operation]);
		await platform.close();
	});

	it("passes the hub's refusals back to the client", async () => {
		const bridge = fakeBridge(() => reply({ code: "FORBIDDEN" }, 403));
		const platform = createDesktopPlatform(bridge);
		const client = api(platform);
		for (const read of [
			() => client.getOwnerSettings(),
			() => client.pageConversations(id(7)),
			() => client.pageMessages(id(20), cursor(31)),
			() => client.getMessageBody(id(30)),
			() => client.cancelOutboxItem(id(5)),
		])
			await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await platform.close();
	});

	it.each([
		["another origin", "https://dytest.example.invalid/api/v1/settings", "GET"],
		["a device route", `${DESKTOP_API_ORIGIN}/device/v1/admin`, "GET"],
		["a path that climbs", `${DESKTOP_API_ORIGIN}/api/v1/accounts/../../device/v1/admin`, "GET"],
		["an encoded path", `${DESKTOP_API_ORIGIN}/api/v1%2Fsettings`, "GET"],
		["an account that is not an id", `${DESKTOP_API_ORIGIN}/api/v1/accounts/dytest`, "GET"],
		["an extra query", `${DESKTOP_API_ORIGIN}/api/v1/accounts?afterId=${id(1)}&all=1`, "GET"],
		["another cursor name", `${DESKTOP_API_ORIGIN}/api/v1/accounts?dytest=${id(1)}`, "GET"],
		["a query on settings", `${DESKTOP_API_ORIGIN}/api/v1/settings?token=dytest`, "GET"],
		["a fragment", `${DESKTOP_API_ORIGIN}/api/v1/settings#dytest`, "GET"],
		["another method", `${DESKTOP_API_ORIGIN}/api/v1/settings`, "DELETE"],
		["a write to accounts", `${DESKTOP_API_ORIGIN}/api/v1/accounts`, "POST"],
		["a query on the AI instances", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances?all=1`, "GET"],
		["an end of the AI instances", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances`, "DELETE"],
		["the state of no id", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances/dytest/state`, "GET"],
		["a query on a state", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances/${id(1)}/state?a=1`, "GET"],
		["an AI instance itself", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances/${id(1)}`, "GET"],
		["a write to a state", `${DESKTOP_API_ORIGIN}/api/v1/ai/instances/${id(1)}/state`, "PUT"],
		["a cursor that is not an id", `${SCHEDULED}?afterId=dytest`, "GET"],
		["an empty cursor", `${SCHEDULED}?afterId=`, "GET"],
		["a repeated cursor", `${SCHEDULED}?afterId=${id(1)}&afterId=${id(2)}`, "GET"],
		["another query on the list", `${SCHEDULED}?limit=1`, "GET"],
		["another cursor name on the list", `${SCHEDULED}?dytest=${id(1)}`, "GET"],
		["one scheduled send", `${SCHEDULED}/${id(1)}`, "GET"],
		["a write to the list", SCHEDULED, "POST"],
		["a cancellation that is not a POST", `${SCHEDULED}/${id(1)}/cancel`, "GET"],
		["a cancellation without an id", `${SCHEDULED}//cancel`, "POST"],
		["a cancellation of two sends", `${SCHEDULED}/${id(1)}/${id(2)}/cancel`, "POST"],
		["a query on a cancellation", `${SCHEDULED}/${id(1)}/cancel?force=1`, "POST"],
		["another change to a send", `${SCHEDULED}/${id(1)}/approve`, "POST"],
		["a query on the notice", `${DESKTOP_API_ORIGIN}/api/v1/scheduling/notice?a=1`, "PUT"],
		["taking the notice back", `${DESKTOP_API_ORIGIN}/api/v1/scheduling/notice`, "DELETE"],
	])("refuses %s without a native call", async (_name, url, method) => {
		const bridge = fakeBridge(() => reply(settings));
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.fetch(new Request(url, { method })))).toBe("INVALID_REQUEST");
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});

	it("refuses every other request for mail without a native call", async () => {
		const bridge = fakeBridge(() => reply(conversationPage));
		const platform = createDesktopPlatform(bridge);
		const list = `conversations?accountId=${id(7)}`;
		const messages = `conversations/${id(20)}/messages`;
		const before = `before=${cursor(1)}`;
		for (const [method, path] of [
			["GET", "conversations"],
			["GET", "conversations?accountId="],
			["GET", "conversations?accountId=dytest"],
			["GET", `${list}&accountId=${id(7)}`],
			["GET", `conversations?${before}&accountId=${id(7)}`],
			["GET", `${list}&before=${id(1)}`],
			["GET", `${list}&before=`],
			["GET", `${list}&${before}&${before}`],
			["GET", `${list}&limit=1000`],
			["GET", `${list}#dytest`],
			["GET", `conversations/${id(20)}`],
			["GET", "conversations//messages"],
			["GET", "conversations/dytest/messages"],
			["GET", `${messages}?before=`],
			["GET", `${messages}?before=01.${id(1)}`],
			["GET", `${messages}?${before}&${before}`],
			["GET", `${messages}?after=${cursor(1)}`],
			["GET", `${messages}/${id(30)}`],
			["GET", "messages/dytest/body"],
			["GET", `messages/${id(30)}`],
			["GET", `messages/${id(30)}/raw`],
			["GET", `messages/${id(30)}/body?${before}`],
			["POST", list],
			["DELETE", messages],
			["PUT", `messages/${id(30)}/body`],
		] as const) {
			const request = new Request(`${DESKTOP_API_ORIGIN}/api/v1/${path}`, { method });
			expect(await failure(platform.fetch(request)), `${method} ${path}`).toBe("INVALID_REQUEST");
		}
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});

	it("refuses a body on the changes that have none without a native call", async () => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		for (const [method, url] of [
			["PUT", `${DESKTOP_API_ORIGIN}/api/v1/scheduling/notice`],
			["POST", `${SCHEDULED}/${id(1)}/cancel`],
		] as const)
			expect(await failure(platform.fetch(new Request(url, { method, body: "{}" })))).toBe(
				"INVALID_REQUEST",
			);
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});

	it.each([
		["a cancellation", `${SCHEDULED}/${id(1)}/cancel`, "POST", null],
		["the notice", `${DESKTOP_API_ORIGIN}/api/v1/scheduling/notice`, "PUT", null],
		["the settings", `${DESKTOP_API_ORIGIN}/api/v1/settings`, "PUT", JSON.stringify(settings)],
	])("makes no native call for %s that is given up at once", async (_name, url, method, body) => {
		const bridge = fakeBridge(() => reply(settings));
		const platform = createDesktopPlatform(bridge);
		const caller = new AbortController();
		const ask = (signal: AbortSignal | null) =>
			failure(platform.fetch(new Request(url, { method, body, signal })));
		const asked = ask(caller.signal);
		caller.abort();
		expect(await asked).toBe("UNAVAILABLE");
		const last = ask(null);
		await platform.close();
		expect(await last).toBe("UNAVAILABLE");
		expect(bridge.calls).toEqual([]);
	});

	it("refuses an empty or oversized settings body without a native call", async () => {
		const bridge = fakeBridge(() => reply(settings));
		const platform = createDesktopPlatform(bridge);
		for (const body of ["", "s".repeat(4097)])
			expect(
				await failure(
					platform.fetch(
						new Request(`${DESKTOP_API_ORIGIN}/api/v1/settings`, { method: "PUT", body }),
					),
				),
			).toBe("INVALID_REQUEST");
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});
});

describe("opening a review in the trusted window", () => {
	const review: DesktopReview = { kind: "plugin.upgrade", ids: [id(40), id(42)] };

	it("passes on the kind and the ids", async () => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		const confirm: DesktopReview = { kind: "pair-confirm", ids: [id(2)], preset: "desktop" };
		await expect(platform.openReview(review, signal())).resolves.toBe("opened");
		const connect: DesktopReview = { kind: "ai.credential-connect", ids: [id(11)] };
		await expect(platform.openReview(confirm, signal())).resolves.toBe("opened");
		await expect(platform.openReview(connect, signal())).resolves.toBe("opened");
		expect(bridge.reviews).toEqual([review, confirm, connect]);
		expect(bridge.calls).toEqual([]);
		await platform.close();
	});

	it.each([
		["a statement", { ...review, statement: "DYTEST-statement" }],
		["a PIN", { ...review, pin: "000000" }],
		["a URL", { ...review, ids: ["https://dytest.example.invalid", id(42)] }],
		["one id twice", { ...review, ids: [id(40), id(40)] }],
		["another admin operation", { kind: "security.key-rotate", ids: [] }],
		["nothing", null],
	])("refuses %s", async (_name, value) => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.openReview(value as DesktopReview, signal()))).toBe(
			"INVALID_REQUEST",
		);
		expect(bridge.reviews).toEqual([]);
		await platform.close();
	});

	it.each([
		["FORBIDDEN", "FORBIDDEN"],
		["POLICY_DENIED", "FORBIDDEN"],
		["STALE", "STALE"],
		["NOT_FOUND", "STALE"],
		["WINDOW_UNAVAILABLE", "UNAVAILABLE"],
		["constructor", "UNAVAILABLE"],
		["DYTEST-private", "UNAVAILABLE"],
	])("turns a native %s into %s", async (native, expected) => {
		const bridge = fakeBridge();
		bridge.review = () => native;
		const platform = createDesktopPlatform(bridge);
		await expect(platform.openReview(review, signal())).resolves.toBe(expected);
		await platform.close();
	});
});

describe("opening a page in the system's browser", () => {
	it.each(["opened", "declined"])(
		"passes on the page's name and takes %s for an answer",
		async (native) => {
			const bridge = fakeBridge();
			bridge.page = () => native;
			const platform = createDesktopPlatform(bridge);
			expect(await failure(platform.openPage("manage-usage", signal()))).toBe("resolved");
			expect(bridge.pages).toEqual(["manage-usage"]);
			expect(bridge.calls).toEqual([]);
			await platform.close();
		},
	);

	it.each([
		["an address", "https://dytest.example.invalid/usage"],
		["a page the app doesn't know", "dytest-page"],
		["a name with more to it", "manage-usage?to=dytest"],
		["a list", ["manage-usage"]],
		["nothing", undefined],
	])("refuses %s without a native call", async (_name, value) => {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.openPage(value as KnownPage, signal()))).toBe("INVALID_REQUEST");
		expect(bridge.pages).toEqual([]);
		await platform.close();
	});

	it.each<[string, () => unknown]>([
		["an error code", () => "EXTERNAL_OPEN_FAILED"],
		["an unknown answer", () => "DYTEST-private"],
		["no answer", () => undefined],
		[
			"a native failure",
			() => {
				throw new Error("DYTEST-private");
			},
		],
	])("reports %s with its fixed error", async (_name, native) => {
		const bridge = fakeBridge();
		bridge.page = () => native() as string;
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.openPage("manage-usage", signal()))).toBe("UNAVAILABLE");
		expect(bridge.pages).toEqual(["manage-usage"]);
		await platform.close();
	});
});

describe("desktop event frames", () => {
	function open(after: string | null = null) {
		const bridge = fakeBridge();
		const platform = createDesktopPlatform(bridge);
		const caller = new AbortController();
		const frames: EventFrame[] = [];
		const done = failure(platform.events({ after }, caller.signal, (frame) => frames.push(frame)));
		return { bridge, platform, caller, frames, done };
	}
	const ready = { type: "ready", cursor: "1" };
	const event = { type: "event", cursor: "2", kind: "devices.changed", ids: [id(2)] };

	it("passes on checked frames in order and stops after a reset", async () => {
		const run = open("0");
		const stream = streamAt(run.bridge, 0);
		expect(stream.after).toBe("0");
		const reset = { type: "reset", reason: "epoch_changed" };
		for (const frame of [ready, event, reset, event]) stream.send(frame);
		expect(run.frames).toEqual([ready, event, reset]);
		expect(stream.signal.aborted).toBe(true);
		expect(await run.done).toBe("resolved");
		await run.platform.close();
	});

	it.each([
		["an event before the stream is ready", event],
		["an unknown field", { ...ready, token: "DYTEST-token" }],
		["text that is not JSON", "ready"],
		["a repeated key", '{"type":"ready","cursor":"1","cursor":"2"}'],
		["an oversized frame", JSON.stringify(ready).padEnd(65_537)],
	])("ends the stream on %s", async (_name, frame) => {
		const run = open();
		const stream = streamAt(run.bridge, 0);
		stream.send(frame);
		stream.send(ready);
		expect(run.frames).toEqual([]);
		expect(stream.signal.aborted).toBe(true);
		expect(await run.done).toBe("INVALID_RESPONSE");
		await run.platform.close();
	});

	it("refuses a position the contract does not allow", async () => {
		const run = open("c".repeat(513));
		expect(await run.done).toBe("INVALID_REQUEST");
		expect(run.bridge.streams).toEqual([]);
		await run.platform.close();
	});

	it("reconnects through the event session from the last refreshed position", async () => {
		vi.useFakeTimers();
		try {
			const bridge = fakeBridge();
			const platform = createDesktopPlatform(bridge);
			const refetch = vi.fn(async () => {});
			const session = createEventSession({ platform, refetch });
			session.start();
			streamAt(bridge, 0).send(ready);
			await vi.advanceTimersByTimeAsync(0);
			streamAt(bridge, 0).end();
			await vi.advanceTimersByTimeAsync(250);
			expect(streamAt(bridge, 1).after).toBe("1");
			streamAt(bridge, 1).send({ type: "ready", cursor: "3" });
			await vi.advanceTimersByTimeAsync(0);
			expect(refetch).toHaveBeenCalledTimes(2);
			await session.close();
			await platform.close();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("closing the desktop platform", () => {
	it("ends and joins every call and stream before it closes the native side", async () => {
		const answered = Promise.withResolvers<DesktopReply>();
		const bridge = fakeBridge(() => answered.promise);
		const platform = createDesktopPlatform(bridge);
		const read = failure(platform.status(signal()));
		const stream = failure(platform.events({ after: null }, signal(), () => {}));
		const closing = platform.close();
		expect(platform.close()).toBe(closing);
		await stream;
		expect(bridge.calls[0]?.signal.aborted).toBe(true);
		expect(bridge.closes).toBe(0);
		answered.resolve(reply(status));
		await closing;
		expect(await read).toBe("UNAVAILABLE");
		expect(bridge.closes).toBe(1);
		expect(await failure(platform.status(signal()))).toBe("UNAVAILABLE");
		expect(
			await failure(platform.openReview({ kind: "plugin.install", ids: [id(1), id(2)] }, signal())),
		).toBe("UNAVAILABLE");
		expect(await failure(platform.openPage("manage-usage", signal()))).toBe("UNAVAILABLE");
		expect(bridge.calls).toHaveLength(1);
		expect(bridge.reviews).toEqual([]);
		expect(bridge.pages).toEqual([]);
	});

	it("reports a native close failure with its fixed error", async () => {
		const bridge = fakeBridge();
		bridge.close = () => Promise.reject(new Error("DYTEST-private"));
		const platform = createDesktopPlatform(bridge);
		expect(await failure(platform.close())).toBe("UNAVAILABLE");
	});
});
