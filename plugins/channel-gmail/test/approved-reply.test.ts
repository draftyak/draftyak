import { createFake, GMAIL_HOST } from "@draftyak/fakes";
import { createMockHub, type MockHub } from "@draftyak/plugin-testkit";
import { SEND_TICKET_META } from "@draftyak/protocol/send-ticket";
import { CurrentSendSnapshotV1 } from "@draftyak/protocol/snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { renderGmailRequest } from "../../../apps/hub/src/outbox/renderers/gmail-rfc5322.ts";
import { ACCOUNT, gmailMailbox, gmailPlugin, NOW, THREAD } from "./fixtures.ts";

const OUTBOX = "00000000000000000000000004";
const QUESTION_ID = "<DYTEST-question@draftyak.example>";
const stamp = {
	messageId: "<DYTEST-claim@mail.draftyak.example>",
	dateMs: NOW,
	mimeBoundary: "0123456789abcdef01234567",
	uploadBoundary: "draftyak_upload_0123456789abcdef",
};
const snapshot = CurrentSendSnapshotV1.parse({
	v: 1,
	kind: "email",
	hub: "1".repeat(64),
	epoch: 1,
	outbox: OUTBOX,
	account: ACCOUNT,
	conversation: null,
	body: { text: "Friday works.\n", footer: "Owner\n" },
	attachments: [],
	schedule: { kind: "now" },
	source: {
		draft: "00000000000000000000000005",
		rev: 1,
		authors: [{ kind: "owner", id: "00000000000000000000000006" }],
	},
	email: {
		from: "owner@draftyak.example",
		to: ["ada@draftyak.example"],
		cc: ["carol@draftyak.example"],
		bcc: [],
		subject: "Lunch",
		inReplyTo: QUESTION_ID,
		references: [QUESTION_ID],
		threadId: THREAD,
	},
});
// Written out here, so a change on either side shows up.
const approved = [
	"From: owner@draftyak.example",
	"To: ada@draftyak.example",
	"Cc: carol@draftyak.example",
	`In-Reply-To: ${QUESTION_ID}`,
	`References: ${QUESTION_ID}`,
	"Subject: Lunch",
	`Message-ID: ${stamp.messageId}`,
	"Date: Fri, 02 Jan 2026 03:04:05 +0000",
	"Content-Transfer-Encoding: 7bit",
	"MIME-Version: 1.0",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Friday works.",
	"",
	"Owner",
	"",
].join("\r\n");

const hubs: MockHub[] = [];
afterEach(async () => {
	await Promise.all(hubs.splice(0).map((hub) => hub.close()));
});

/** The hub's own renderer, the plugin and FakeGmail; `lost` drops Gmail's answer to the send. */
function open({ lost = false } = {}) {
	const { backend, upstream } = gmailMailbox("full");
	let sends = 0;
	const provider = createFake(
		{
			async fetch(request) {
				const answer = await upstream.fetch(request);
				if (request.method !== "POST") return answer;
				sends++;
				return lost ? new Response(null, { status: 503 }) : answer;
			},
		},
		{ host: GMAIL_HOST },
	);
	const hub = createMockHub({
		mode: "in-memory",
		plugin: gmailPlugin("full"),
		upstreams: [provider],
		account: { id: ACCOUNT, mode: "full" },
	});
	hubs.push(hub);
	return {
		backend,
		sends: () => sends,
		async send() {
			const rendered = await renderGmailRequest({ snapshot, stamp, attachments: [] });
			const { method, url, contentType, headers, body } = rendered;
			const mintedAt = Date.now();
			const deliverBy = mintedAt + 120_000;
			const ticket = hub.host.mintTicket({
				outboxId: OUTBOX,
				method,
				url,
				headers,
				body,
				mintedAt,
				deliverBy,
			});
			const args = { method, url, contentType, body: hub.host.putBlob(body) };
			const result = await hub.call("channel_send", args, { [SEND_TICKET_META]: ticket });
			return result.structuredContent;
		},
		async reconcile() {
			const target = { kind: "email", threadId: THREAD, rfc822MessageId: stamp.messageId };
			const result = await hub.call("channel_send_reconcile", { attemptAt: NOW, target });
			return result.structuredContent;
		},
	};
}

describe("an approved reply from the hub's Gmail renderer", () => {
	it("reaches Gmail byte for byte in its thread", async () => {
		const f = open();
		expect(await f.send()).toEqual({ message: { kind: "email", providerId: "sent_1" } });
		const { raw, threadId, labelIds } = f.backend.message("sent_1");
		expect(Buffer.from(raw).toString()).toBe(approved);
		expect({ threadId, labelIds }).toEqual({ threadId: THREAD, labelIds: ["SENT"] });
		expect(f.sends()).toBe(1);
	});

	it.each([
		["as it was sent", {}],
		[
			"with Gmail's own Date and Message-ID",
			{ date: "Fri, 02 Jan 2026 03:04:06 +0000", messageId: "<DYTEST-gmail@mail.example>" },
		],
	])("is found again after a lost answer, %s", async (_label, changes) => {
		const f = open({ lost: true });
		f.backend.queueSend({ kind: "accept", ...changes });
		expect(await f.send()).toEqual({ code: "SEND_UNCERTAIN" });
		expect(await f.reconcile()).toMatchObject({
			candidates: [{ providerId: "sent_1", threadId: THREAD, labelIds: ["SENT"] }],
			complete: true,
		});
		expect(f.sends()).toBe(1);
	});

	it.each([
		["mail-rate-limit", 7_200, "mail-sending"],
		["concurrent-rate-limit", 1, "concurrent-requests"],
	] as const)("keeps Gmail's %s apart and finds nothing sent", async (kind, seconds, detail) => {
		const f = open();
		f.backend.queueSend({ kind, retryAfterSeconds: seconds });
		expect(await f.send()).toEqual({
			code: "SEND_UNCERTAIN",
			detail,
			retryAfterMs: seconds * 1_000,
		});
		expect(await f.reconcile()).toEqual({ candidates: [], complete: true });
		expect(f.sends()).toBe(1);
	});
});
