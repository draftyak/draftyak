// @vitest-environment node
import { type ApiClient, createApiClient } from "@draftyak/client";
import {
	DRAFT_COMMAND_BYTES,
	DRAFT_REQUEST_BYTES,
	DRAFT_RESPONSE_BYTES,
	INBOX_RESPONSE_BYTES,
} from "@draftyak/protocol/inbox-api";
import { afterEach, describe, expect, it } from "vitest";
import {
	createDraftController,
	type DraftController,
} from "../../src/composer/draft-controller.ts";
import { createSendRequests } from "../../src/composer/send-request.ts";
import type { DesktopCall, DesktopOperation } from "../../src/desktop/desktop-bridge.ts";
import {
	createDesktopPlatform,
	DESKTOP_API_ORIGIN,
	type DesktopPlatform,
	DesktopPlatformError,
} from "../../src/desktop/desktop-platform.ts";
import {
	ACCOUNT,
	CONVERSATION,
	content,
	current,
	DRAFT,
	proposal,
	revision,
} from "../composer/draft-fixtures.ts";
import { type FakeBridge, fakeBridge, id, reply } from "./desktop-fixtures.ts";

const MESSAGE = id(30);
const ITEM = id(50);
const NOW = { kind: "now" } as const;
const API = `${DESKTOP_API_ORIGIN}/api/v1`;
const platforms: DesktopPlatform[] = [];
afterEach(async () => {
	for (const platform of platforms.splice(0)) await platform.close();
});

function open(answer: FakeBridge["answer"]): {
	readonly bridge: FakeBridge;
	readonly platform: DesktopPlatform;
	readonly client: ApiClient;
} {
	const bridge = fakeBridge(answer);
	const platform = createDesktopPlatform(bridge);
	platforms.push(platform);
	const client = createApiClient({ transport: platform, baseUrl: new URL(DESKTOP_API_ORIGIN) });
	return { bridge, platform, client };
}
async function failure(work: Promise<unknown>): Promise<unknown> {
	return work.then(
		() => "resolved",
		(error: unknown) => (error instanceof DesktopPlatformError ? error.code : error),
	);
}
const parsed = (body: Uint8Array | null): unknown =>
	body && JSON.parse(new TextDecoder().decode(body));
const seen = (bridge: FakeBridge): unknown[] =>
	bridge.calls.map(({ call }) => ({ ...call, body: parsed(call.body) }));

/** One request of the typed client for each operation, with a true answer to it. */
const REQUESTS: readonly (readonly [
	operation: DesktopOperation,
	ask: (client: ApiClient) => Promise<unknown>,
	call: Partial<Record<keyof DesktopCall, unknown>>,
	answer: unknown,
])[] = [
	[
		"listConversationDrafts",
		(client) => client.listConversationDrafts(CONVERSATION),
		{ id: CONVERSATION },
		{ conversationId: CONVERSATION, drafts: [current(3).draft] },
	],
	["getCurrentDraft", (client) => client.getCurrentDraft(DRAFT), { id: DRAFT }, current(3)],
	[
		"pageDraftRevisions",
		(client) => client.pageDraftRevisions(DRAFT),
		{ id: DRAFT },
		{ draftId: DRAFT, revisions: [revision(1), revision(2)], nextAfterRev: 2 },
	],
	[
		"pageDraftRevisions",
		(client) => client.pageDraftRevisions(DRAFT, 2),
		{ id: DRAFT, before: "2" },
		{ draftId: DRAFT, revisions: [revision(3)], nextAfterRev: null },
	],
	[
		"saveDraftRevision",
		(client) =>
			client.saveDraftRevision(DRAFT, { expectedRev: 3, content: content("DYTEST fourth") }),
		{ id: DRAFT, body: { expectedRev: 3, content: content("DYTEST fourth") } },
		{ outcome: "saved", current: current(4, "DYTEST fourth") },
	],
	[
		"startReplyDraft",
		(client) => client.startReplyDraft(MESSAGE, { mode: "reply-all" }),
		{ id: MESSAGE, body: { mode: "reply-all" } },
		{ outcome: "created", messageId: MESSAGE, current: current(1, "") },
	],
	[
		"discardDraft",
		(client) => client.discardDraft(DRAFT, { expectedRev: 3 }),
		{ id: DRAFT, body: { expectedRev: 3 } },
		{ outcome: "discarded", current: current(3, undefined, undefined, { state: "discarded" }) },
	],
	[
		"requestDraftSend",
		(client) => client.requestDraftSend(DRAFT, { expectedRev: 3, schedule: NOW }),
		{ id: DRAFT, body: { expectedRev: 3, schedule: NOW } },
		{ kind: "waiting", item: proposal(50, "PENDING_APPROVAL", { rev: 3 }) },
	],
	[
		"pageOutboxItems",
		(client) => client.pageOutboxItems(ACCOUNT),
		{ id: ACCOUNT },
		{ accountId: ACCOUNT, items: [proposal(50, "SENT")], nextBefore: ITEM },
	],
	[
		"pageOutboxItems",
		(client) => client.pageOutboxItems(ACCOUNT, ITEM),
		{ id: ACCOUNT, before: ITEM },
		{ accountId: ACCOUNT, items: [proposal(49, "FAILED")], nextBefore: null },
	],
	["getOutboxItem", (client) => client.getOutboxItem(ITEM), { id: ITEM }, proposal(50, "SENT")],
];

describe("a draft or send request over the desktop platform", () => {
	it.each(REQUESTS)("is a named %s with its id, its place and its body", async (...row) => {
		const [operation, ask, call, answer] = row;
		const { bridge, client } = open(() => reply(answer));
		await expect(ask(client)).resolves.toEqual(answer);
		expect(seen(bridge)).toEqual([{ operation, id: null, before: null, body: null, ...call }]);
	});

	it.each(REQUESTS)("reports each refusal of a %s", async (_operation, ask) => {
		for (const [status, code] of [
			[400, "INVALID_REQUEST"],
			[403, "FORBIDDEN"],
			[503, "UNAVAILABLE"],
		] as const) {
			const { client } = open(() => reply({ code }, status));
			await expect(ask(client)).rejects.toMatchObject({ code });
		}
	});

	it("reports a draft, message, account or send that the owner doesn't have", async () => {
		const { client } = open(() => reply({ code: "NOT_FOUND" }, 404));
		for (const [operation, ask] of REQUESTS)
			await expect(ask(client), operation).rejects.toMatchObject({
				// A conversation without drafts is an empty list, so the hub never answers that way.
				code: operation === "listConversationDrafts" ? "CLIENT_INVALID_RESPONSE" : "NOT_FOUND",
			});
	});

	it("gives the client nothing of another draft, message, account or send", async () => {
		const other = id(77);
		const answers = new Map(REQUESTS.map(([operation, , , answer]) => [operation, answer]));
		const { client } = open(({ operation }) => reply(answers.get(operation)));
		for (const ask of [
			() => client.listConversationDrafts(other),
			() => client.getCurrentDraft(other),
			() => client.pageDraftRevisions(other, 2),
			() => client.saveDraftRevision(other, { expectedRev: 3, content: content("DYTEST fourth") }),
			() => client.startReplyDraft(other, { mode: "reply" }),
			() => client.discardDraft(other, { expectedRev: 3 }),
			() => client.requestDraftSend(other, { expectedRev: 3, schedule: NOW }),
			() => client.pageOutboxItems(other),
			() => client.getOutboxItem(other),
		])
			await expect(ask()).rejects.toMatchObject({ code: "CLIENT_INVALID_RESPONSE" });
	});
});

const CHANGES = [
	["saveDraftRevision", `drafts/${DRAFT}/revisions`, DRAFT_REQUEST_BYTES],
	["startReplyDraft", `messages/${MESSAGE}/drafts`, DRAFT_COMMAND_BYTES],
	["discardDraft", `drafts/${DRAFT}/discard`, DRAFT_COMMAND_BYTES],
	["requestDraftSend", `drafts/${DRAFT}/send-requests`, 1024],
] as const;
const READS = [
	["listConversationDrafts", `drafts?conversationId=${CONVERSATION}`, DRAFT_RESPONSE_BYTES],
	["getCurrentDraft", `drafts/${DRAFT}`, DRAFT_RESPONSE_BYTES],
	["pageDraftRevisions", `drafts/${DRAFT}/revisions`, DRAFT_RESPONSE_BYTES],
	["pageOutboxItems", `outbox?accountId=${ACCOUNT}`, INBOX_RESPONSE_BYTES],
	["getOutboxItem", `outbox/${ITEM}`, INBOX_RESPONSE_BYTES],
] as const;

describe("the size of a draft or send request", () => {
	it.each([
		...READS.map(([operation, path, limit]) => [operation, "GET", path, limit] as const),
		...CHANGES.map(([operation, path]) => [operation, "POST", path, DRAFT_RESPONSE_BYTES] as const),
	])("leaves an answer to %s at the hub's own limit", async (operation, method, path, limit) => {
		let size = limit;
		const { bridge, platform } = open(() => ({ status: 200, body: new Uint8Array(size) }));
		const body = method === "POST" ? "{}" : null;
		const ask = () => platform.fetch(new Request(`${API}/${path}`, { method, body }));
		expect((await (await ask()).arrayBuffer()).byteLength).toBe(limit);
		size += 1;
		expect(await failure(ask())).toBe("INVALID_RESPONSE");
		expect(bridge.calls.map(({ call }) => call.operation)).toEqual([operation, operation]);
	});

	it.each(CHANGES)("holds a %s to the hub's own limit", async (operation, path, limit) => {
		const { bridge, platform } = open(() => reply({}));
		const ask = (size: number) =>
			platform.fetch(
				new Request(`${API}/${path}`, { method: "POST", body: new Uint8Array(size).fill(0x20) }),
			);
		expect((await ask(limit)).status).toBe(200);
		expect(bridge.calls.map(({ call }) => [call.operation, call.body?.byteLength])).toEqual([
			[operation, limit],
		]);
		for (const size of [limit + 1, 0]) expect(await failure(ask(size))).toBe("INVALID_REQUEST");
		expect(bridge.calls).toHaveLength(1);
	});
});

it("refuses every other request about drafts and sends without a native call", async () => {
	const { bridge, platform } = open(() => reply(current(3)));
	const draft = `drafts/${DRAFT}`;
	const answers = `messages/${MESSAGE}/drafts`;
	const list = `outbox?accountId=${ACCOUNT}`;
	for (const [method, path] of [
		["GET", "drafts"],
		["GET", "drafts?conversationId="],
		["GET", "drafts?conversationId=dytest"],
		["GET", `drafts?conversationId=${CONVERSATION}&state=open`],
		["GET", `drafts?conversationId=${CONVERSATION}&conversationId=${CONVERSATION}`],
		["GET", `drafts?accountId=${ACCOUNT}`],
		["POST", `drafts?conversationId=${CONVERSATION}`],
		["POST", "drafts"],
		["GET", "drafts/dytest"],
		["GET", `${draft}/`],
		["GET", `${draft}?rev=1`],
		["GET", `${draft}#dytest`],
		["PUT", draft],
		["DELETE", draft],
		["GET", `${draft}/revisions?`],
		["GET", `${draft}/revisions?afterRev=`],
		["GET", `${draft}/revisions?afterRev=-1`],
		["GET", `${draft}/revisions?afterRev=01`],
		["GET", `${draft}/revisions?afterRev=${DRAFT}`],
		["GET", `${draft}/revisions?afterRev=1&afterRev=2`],
		["GET", `${draft}/revisions?before=1`],
		["GET", `${draft}/revisions/1`],
		["POST", `${draft}/revisions?afterRev=1`],
		["PUT", `${draft}/revisions`],
		["GET", `${draft}/discard`],
		["POST", `${draft}/discard?expectedRev=1`],
		["GET", `${draft}/send-requests`],
		["POST", `${draft}/send-requests/${ITEM}/approve`],
		["POST", `${draft}/send`],
		["POST", `${draft}/approve`],
		["POST", `drafts/${DRAFT}/${DRAFT}/send-requests`],
		["GET", answers],
		["POST", `${answers}?mode=reply`],
		["POST", "messages/dytest/drafts"],
		["GET", "outbox"],
		["GET", "outbox?accountId="],
		["GET", `${list}&before=`],
		["GET", `${list}&before=1.${ITEM}`],
		["GET", `${list}&before=${ITEM}&before=${ITEM}`],
		["GET", `${list}&state=APPROVED`],
		["GET", `outbox?before=${ITEM}&accountId=${ACCOUNT}`],
		["POST", list],
		["GET", "outbox/dytest"],
		["GET", `outbox/${ITEM}/snapshot`],
		["POST", `outbox/${ITEM}`],
		["POST", `outbox/${ITEM}/approve`],
		["POST", `outbox/${ITEM}/send`],
		["DELETE", `outbox/${ITEM}`],
	] as const) {
		const body = method === "GET" || method === "DELETE" ? null : "{}";
		const request = new Request(`${API}/${path}`, { method, body });
		expect(await failure(platform.fetch(request)), `${method} ${path}`).toBe("INVALID_REQUEST");
	}
	expect(bridge.calls).toEqual([]);
});

it.each(CHANGES)(
	"makes no native %s call for a caller who gives up at once",
	async (_name, path) => {
		const { bridge, platform } = open(() => reply(current(3)));
		const caller = new AbortController();
		const { signal } = caller;
		const asked = failure(
			platform.fetch(new Request(`${API}/${path}`, { method: "POST", body: "{}", signal })),
		);
		caller.abort();
		expect(await asked).toBe("UNAVAILABLE");
		expect(bridge.calls).toEqual([]);
	},
);

describe("the composer over the desktop platform", () => {
	/** A hub with one draft, which another device may change in between. */
	function hub(first = current(3, "DYTEST third")) {
		let held = first;
		const items: ReturnType<typeof proposal>[] = [];
		const opened = open(({ operation, body }) => {
			const asked = parsed(body) as { expectedRev: number; content: { body: string } };
			switch (operation) {
				case "listConversationDrafts":
					return reply({ conversationId: CONVERSATION, drafts: [held.draft] });
				case "getCurrentDraft":
					return reply(held);
				case "pageOutboxItems":
					return reply({ accountId: ACCOUNT, items, nextBefore: null });
				case "saveDraftRevision":
					if (asked.expectedRev !== held.draft.rev)
						return reply({ outcome: "conflict", current: held });
					held = current(held.draft.rev + 1, asked.content.body);
					return reply({ outcome: "saved", current: held });
				case "requestDraftSend":
					if (asked.expectedRev !== held.draft.rev)
						return reply({ kind: "conflict", current: held });
					items.push(proposal(50, "PENDING_APPROVAL", { rev: held.draft.rev }));
					return reply({ kind: "waiting", item: items[0] });
				default:
					return reply({ code: "UNAVAILABLE" }, 503);
			}
		});
		return {
			...opened,
			elsewhere(text: string) {
				held = current(held.draft.rev + 1, text);
			},
		};
	}
	function ready(controller: DraftController) {
		const snapshot = controller.getSnapshot();
		if (snapshot.status !== "ready") throw new Error(`DYTEST draft is ${snapshot.status}`);
		return snapshot;
	}
	const changes = (bridge: FakeBridge): unknown[] =>
		bridge.calls
			.filter(({ call }) => call.body !== null)
			.map(({ call }) => [
				call.operation,
				(parsed(call.body) as { expectedRev: number }).expectedRev,
			]);
	/** The browser's controllers, with the native side as their only source. */
	async function compose(client: ApiClient) {
		const controller = createDraftController(client);
		const requests = createSendRequests(client, controller);
		controller.open(ACCOUNT, CONVERSATION);
		await expect.poll(() => controller.getSnapshot().status).toBe("ready");
		ready(controller).editor.mount();
		const save = async (text: string): Promise<void> => {
			const { editor, draft, revision: shown } = ready(controller);
			editor.type(text);
			await controller.save({
				draftId: draft.id,
				expectedRev: editor.getSnapshot().baseRev,
				content: { ...shown.content, body: text },
			});
		};
		const close = () => Promise.all([requests.close(), controller.close()]);
		return { controller, requests, save, close };
	}

	it("saves the owner's text as the next revision", async () => {
		const { bridge, client } = hub();
		const { controller, save, close } = await compose(client);
		await save("DYTEST fourth");
		expect(ready(controller)).toMatchObject({ save: "saved", changed: false, draft: { rev: 4 } });
		expect(changes(bridge)).toEqual([["saveDraftRevision", 3]]);
		await close();
	});

	it("keeps a newer revision of another device and the owner's own text", async () => {
		const { bridge, client, elsewhere } = hub();
		const { controller, save, close } = await compose(client);
		elsewhere("DYTEST from the phone");
		await save("DYTEST fourth");
		const shown = ready(controller);
		expect(shown).toMatchObject({ save: "conflict", changed: true, draft: { rev: 4 } });
		expect(shown.revision.content.body).toBe("DYTEST from the phone");
		expect(shown.editor.getSnapshot().body).toBe("DYTEST fourth");
		expect(changes(bridge)).toEqual([["saveDraftRevision", 3]]);
		await close();
	});

	it("asks once for a send of the saved revision, which then waits for approval", async () => {
		const { bridge, client } = hub();
		const { controller, requests, close } = await compose(client);
		await requests.ask(DRAFT, { expectedRev: 3, schedule: NOW });
		expect(requests.get(DRAFT)).toMatchObject({ status: "waiting", itemId: ITEM });
		expect(ready(controller).waiting).toMatchObject({ id: ITEM, state: "PENDING_APPROVAL" });
		expect(changes(bridge)).toEqual([["requestDraftSend", 3]]);
		await close();
	});
});
