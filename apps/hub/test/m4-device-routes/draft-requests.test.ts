import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { DRAFT_COMMAND_BYTES, DRAFT_REQUEST_BYTES } from "@draftyak/protocol/inbox-api";
import { beforeEach, expect, it, vi } from "vitest";
import * as Outbox from "../../src/api/device/outbox-context.ts";
import { SEND_REQUEST_BYTES } from "../../src/api/draft-paths.ts";
import { createNativeDraftApiRoutes } from "../../src/api/draft-routes.ts";
import { createNativeOutboxApiRoutes } from "../../src/api/outbox-routes.ts";
import type { PeerFacts } from "../../src/authz/decide.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { decideDeviceRequest } from "../../src/identity/device-routes/allowlist.ts";
import * as HubSessions from "../../src/lifecycle/session.ts";

const work = vi.hoisted(() => ({
	list: vi.fn(),
	current: vi.fn(),
	revisions: vi.fn(),
	save: vi.fn(),
	startReply: vi.fn(),
	discard: vi.fn(),
	request: vi.fn(),
}));
vi.mock("../../src/api/drafts.ts", () => ({ createNativeDrafts: () => work }));
vi.mock("../../src/api/send-requests.ts", () => ({ createNativeSendRequests: () => work }));

const ID = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const OTHER = "01JAZ3W3B6Q8M2V0G5T9K4X7RJ";
const DRAFTS = "/api/v1/drafts";
const DRAFT = `${DRAFTS}/${ID}`;
const OUTBOX = "/api/v1/outbox";
const REPLY = `/api/v1/messages/${ID}/drafts`;
const NOT_FOUND = '404 {"code":"NOT_FOUND"}';
const INVALID = '400 {"code":"INVALID_REQUEST"}';
const phone: PeerFacts = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 1,
	confirmedEpoch: 1,
	capabilities: CONFIRMATION_PRESETS.mobile,
	sidecarClaim: false,
	bootstrapDone: true,
};
const peer = Object.freeze({}) as NativeDevicePeer;
const session = {} as HubSessions.HubSession;
const context = {} as Outbox.NativeOutboxReadContext;
const routes = [createNativeDraftApiRoutes(session), createNativeOutboxApiRoutes(session)];
/** What the allowlist lets through, a draft or outbox handler answers. */
function ask(method: "GET" | "POST", target: string, body?: string): string | undefined {
	expect(decideDeviceRequest(phone, method, target), target).toBeUndefined();
	const bytes = body === undefined ? undefined : new TextEncoder().encode(body);
	const answers = routes.map((route) => route.dispatch(peer, method, target, bytes));
	const answer = answers.find((found) => found !== undefined);
	return answer && `${answer.status} ${new TextDecoder().decode(answer.body)}`;
}
const content = {
	channel: "email",
	to: ["dytest-recipient@example.invalid"],
	cc: [],
	bcc: [],
	subject: "DYTEST subject",
	body: "DYTEST body",
	attachments: [],
};
const NOW = { kind: "now" };
const CHANGES = [
	["save", `${DRAFT}/revisions`, { expectedRev: 3, content }, DRAFT_REQUEST_BYTES],
	["startReply", REPLY, { mode: "reply-all" }, DRAFT_COMMAND_BYTES],
	["discard", `${DRAFT}/discard`, { expectedRev: 3 }, DRAFT_COMMAND_BYTES],
	["request", `${DRAFT}/send-requests`, { expectedRev: 3, schedule: NOW }, SEND_REQUEST_BYTES],
] as const;
const outbox = vi.spyOn(Outbox, "operateNativeOutbox");
const nothingAsked = (): void => {
	for (const call of [...Object.values(work), outbox]) expect(call).not.toHaveBeenCalled();
};

beforeEach(() => {
	for (const call of Object.values(work)) call.mockReset();
	outbox.mockReset().mockReturnValue(undefined);
	vi.spyOn(HubSessions, "nativeOutboxContext").mockReturnValue(context);
});

it("hands the ids and the revision of an allowed query to the read as they were sent", () => {
	for (const target of [
		`${DRAFTS}?conversationId=${ID}`,
		DRAFT,
		`${DRAFT}/revisions`,
		`${DRAFT}/revisions?afterRev=0`,
		`${DRAFT}/revisions?afterRev=32`,
		`${OUTBOX}?accountId=${ID}`,
		`${OUTBOX}?accountId=${ID}&before=${OTHER}`,
		`${OUTBOX}/${ID}`,
	])
		expect(ask("GET", target), target).toBe(NOT_FOUND);
	expect(work.list.mock.calls).toEqual([[peer, ID]]);
	expect(work.current.mock.calls).toEqual([[peer, ID]]);
	expect(work.revisions.mock.calls).toEqual([
		[peer, ID, 0],
		[peer, ID, 0],
		[peer, ID, 32],
	]);
	expect(outbox.mock.calls.map((call) => call.slice(0, 3))).toEqual(
		Array(3).fill([context, peer, "read"]),
	);
});

it("refuses every other query on drafts and sends before anything is read", () => {
	const revisions = `${DRAFT}/revisions`;
	for (const target of [
		DRAFTS,
		...[
			"",
			"conversationId=",
			"conversationId=x",
			`conversationId=${ID.toLowerCase()}`,
			`conversationId=${ID}&conversationId=${ID}`,
			`conversationId=${ID}&limit=1000`,
			`conversationId=${ID}&state=open`,
			`ConversationId=${ID}`,
			`accountId=${ID}`,
			`conversationId=${ID}#`,
		].map((query) => `${DRAFTS}?${query}`),
		...[
			"",
			"afterRev=",
			"afterRev=-1",
			"afterRev=01",
			"afterRev=1.5",
			"afterRev=1e3",
			"afterRev=0x10",
			"afterRev=1&afterRev=2",
			"afterRev=1&limit=1000",
			"afterRev=1000000000000000",
			"beforeRev=3",
			"afterrev=1",
			`afterRev=${ID}`,
		].map((query) => `${revisions}?${query}`),
		OUTBOX,
		...[
			"",
			"accountId=",
			"accountId=x",
			`before=${ID}`,
			`before=${OTHER}&accountId=${ID}`,
			`accountId=${ID}&before=`,
			`accountId=${ID}&before=0.${ID}`,
			`accountId=${ID}&before=${ID.toLowerCase()}`,
			`accountId=${ID}&before=${OTHER}&before=${OTHER}`,
			`accountId=${ID}&state=APPROVED`,
			`accountId=${ID}&`,
			`accountId=8${ID.slice(1)}`,
		].map((query) => `${OUTBOX}?${query}`),
	])
		expect(ask("GET", target), target).toBe(INVALID);
	nothingAsked();
});

it.each(CHANGES)(
	"hands a %s request over up to its limit and nothing larger",
	(name, target, value, limit) => {
		const text = JSON.stringify(value);
		expect(ask("POST", target, text.padEnd(limit))).toBe(NOT_FOUND);
		expect(work[name].mock.calls).toEqual([[peer, ID, value]]);
		work[name].mockReset();
		expect(ask("POST", target, text.padEnd(limit + 1))).toBe(INVALID);
		nothingAsked();
	},
);

it.each(CHANGES)("refuses a %s request that says anything else", (_name, target, value) => {
	const text = JSON.stringify(value);
	const including = (more: string): string => text.replace("{", `{${more},`);
	for (const body of [
		undefined,
		"",
		"null",
		"[]",
		`${text}x`,
		including('"approved":true'),
		including(`"draftId":"${OTHER}"`),
		including(text.slice(1, -1)),
	])
		expect(ask("POST", target, body), body).toBe(INVALID);
	nothingAsked();
});
