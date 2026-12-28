import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { beforeEach, expect, it, vi } from "vitest";
import { createNativeMailApiRoutes } from "../../src/api/mail-routes.ts";
import type { PeerFacts } from "../../src/authz/decide.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { decideDeviceRequest } from "../../src/identity/device-routes/allowlist.ts";
import type { HubSession } from "../../src/lifecycle/session.ts";

const reads = vi.hoisted(() => ({
	pageConversations: vi.fn(),
	pageMessages: vi.fn(),
	getMessageBody: vi.fn(),
}));
vi.mock("../../src/api/mail.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/api/mail.ts")>()),
	createNativeMailReads: () => reads,
}));

const ID = "01JAZ3W3B6Q8M2V0G5T9K4X7RH";
const BEFORE = `1700000000000.${ID}`;
const CONVERSATIONS = "/api/v1/conversations";
const MESSAGES = `${CONVERSATIONS}/${ID}/messages`;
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
const mail = createNativeMailApiRoutes({} as HubSession);
/** What the allowlist lets through, the mail handler answers. */
function ask(target: string): string | undefined {
	expect(decideDeviceRequest(phone, "GET", target), target).toBeUndefined();
	const answer = mail.dispatch(peer, "GET", target, undefined);
	return answer && `${answer.status} ${new TextDecoder().decode(answer.body)}`;
}

beforeEach(() => {
	for (const read of Object.values(reads)) read.mockReset();
});

it("hands the account and the cursor of an allowed query to the read as they were sent", () => {
	for (const target of [
		`${CONVERSATIONS}?accountId=${ID}`,
		`${CONVERSATIONS}?accountId=${ID}&before=${BEFORE}`,
		MESSAGES,
		`${MESSAGES}?before=${BEFORE}`,
		`/api/v1/messages/${ID}/body`,
	])
		expect(ask(target), target).toBe('404 {"code":"NOT_FOUND"}');
	expect(reads.pageConversations.mock.calls).toEqual([
		[peer, ID, null],
		[peer, ID, BEFORE],
	]);
	expect(reads.pageMessages.mock.calls).toEqual([
		[peer, ID, null],
		[peer, ID, BEFORE],
	]);
	expect(reads.getMessageBody.mock.calls).toEqual([[peer, ID]]);
});

it("refuses every other query on a mail list before anything is read", () => {
	for (const target of [
		CONVERSATIONS,
		...[
			"",
			`before=${BEFORE}`,
			"accountId=",
			`accountId=${ID}&accountId=${ID}`,
			`accountId=${ID}&before=${BEFORE}&before=${BEFORE}`,
			`before=${BEFORE}&accountId=${ID}`,
			`accountId=${ID}&`,
			`accountId=${ID}&before=`,
			`accountId=${ID}&before=${ID}`,
			`accountId=${ID}&before=01.${ID}`,
			`accountId=${ID}&limit=1000`,
			`accountId=${ID}&before=${BEFORE}&limit=1000`,
			`accountID=${ID}`,
			`accountId=${ID.toLowerCase()}`,
			`accountId=8${ID.slice(1)}`,
			`accountId=${ID}%26before=${BEFORE}`,
			`accountId=${ID}?before=${BEFORE}`,
			`accountId=${ID}#`,
			`accountId=${ID}${"&".repeat(100)}`,
		].map((query) => `${CONVERSATIONS}?${query}`),
		...[
			"",
			"before=",
			`before=${ID}`,
			`before=${BEFORE}&before=${BEFORE}`,
			`before=${BEFORE}&limit=1000`,
			`after=${BEFORE}`,
			`accountId=${ID}`,
			`Before=${BEFORE}`,
			`before=${BEFORE}#`,
			`before=${"0".repeat(100)}.${ID}`,
		].map((query) => `${MESSAGES}?${query}`),
	])
		expect(ask(target), target).toBe('400 {"code":"INVALID_REQUEST"}');
	for (const read of Object.values(reads)) expect(read).not.toHaveBeenCalled();
});
