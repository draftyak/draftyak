import {
	createFake,
	createGmailFake,
	createRecorder,
	type Fake,
	GMAIL_HOST,
	GMAIL_MODIFY_SCOPE,
	GMAIL_READONLY_SCOPE,
	type GmailFake,
	manualClock,
} from "@draftyak/fakes";
import type { ChannelContractFixture, MockPlugin } from "@draftyak/plugin-testkit";
import type { MutateRequest } from "@draftyak/protocol/channel-v1";
import type { AccountMode } from "@draftyak/protocol/entities/common";
import type { EmailMessageChange } from "@draftyak/protocol/normalized-change";
import { GMAIL_SEND_URL } from "../src/boundary.ts";
import { createGmailPlugin } from "../src/index.ts";
import { GMAIL_PLUGIN_MANIFEST } from "../src/manifest.ts";

export const ACCOUNT = "00000000000000000000000001";
export const NOW: number = Date.UTC(2026, 0, 2, 3, 4, 5);
export const THREAD = "thread-lunch";
export const REPLY_ID = "<DYTEST-approved@mail.draftyak.example>";
const QUESTION_ID = "<DYTEST-question@draftyak.example>";
const BOUNDARY = "DYTEST_contract_boundary";
export const CONTENT_TYPE: string = `multipart/related; boundary="${BOUNDARY}"`;

const mail = (...lines: string[]): Uint8Array => new TextEncoder().encode(lines.join("\r\n"));
const question = mail(
	"From: Ada <ada@draftyak.example>",
	"To: owner@draftyak.example",
	"Subject: Lunch",
	`Message-ID: ${QUESTION_ID}`,
	"",
	"Are you free on Friday?",
	"",
);
export const reply: Uint8Array = mail(
	"From: owner@draftyak.example",
	"To: Ada <ada@draftyak.example>",
	"Subject: Lunch",
	`Message-ID: ${REPLY_ID}`,
	`In-Reply-To: ${QUESTION_ID}`,
	`References: ${QUESTION_ID}`,
	"",
	"Friday works.",
	"",
);

/** The approved request as the hub renders it: a multipart upload of the exact mail. */
export const rendered: ChannelContractFixture["send"]["rendered"] = {
	outboxId: "00000000000000000000000002",
	method: "POST",
	url: GMAIL_SEND_URL,
	headers: [["content-type", CONTENT_TYPE]],
	body: Uint8Array.from([
		...mail(
			`--${BOUNDARY}`,
			"Content-Type: application/json; charset=UTF-8",
			"",
			JSON.stringify({ threadId: THREAD }),
			`--${BOUNDARY}`,
			"Content-Type: message/rfc822",
			"",
			"",
		),
		...reply,
		...mail("", `--${BOUNDARY}--`, ""),
	]),
};

export function gmailPlugin(mode: AccountMode): MockPlugin {
	return {
		manifest: GMAIL_PLUGIN_MANIFEST,
		entry: Object.freeze({ ...createGmailPlugin(mode), account: ACCOUNT }),
	};
}

/** Google's JSON leaves out an empty list, which FakeGmail sends. */
async function withoutEmptyLabels(answer: Response): Promise<Response> {
	if (!answer.headers.get("content-type")?.includes("json")) return answer;
	const body = JSON.parse(await answer.text(), (key, value) =>
		key === "labelIds" && Array.isArray(value) && value.length === 0 ? undefined : value,
	);
	const headers = new Headers(answer.headers);
	headers.delete("content-length");
	return new Response(JSON.stringify(body), { status: answer.status, headers });
}

/** FakeGmail for one account, with the credential the host's broker would add. */
export function gmailMailbox(mode: AccountMode): { backend: GmailFake; upstream: Fake } {
	const backend = createGmailFake({
		clock: manualClock(NOW),
		accessGrant: () => ({
			scopes: [mode === "full" ? GMAIL_MODIFY_SCOPE : GMAIL_READONLY_SCOPE],
			expiresAt: NOW + 3_600_000,
		}),
	});
	backend.addMessage({
		id: "older",
		threadId: "thread-older",
		raw: question,
		labelIds: ["INBOX"],
		internalDate: NOW - 40 * 86_400_000,
	});
	backend.addMessage({
		id: "question",
		threadId: THREAD,
		raw: question,
		labelIds: ["INBOX", "UNREAD"],
		internalDate: NOW - 60_000,
	});
	const upstream = createFake(
		{
			async fetch(request) {
				const headers = new Headers(request.headers);
				headers.set("authorization", "Bearer synthetic-contract-fixture");
				return withoutEmptyLabels(await backend.fetch(new Request(request, { headers })));
			},
		},
		{ host: GMAIL_HOST, recorder: createRecorder({ headerValues: ["accept", "content-type"] }) },
	);
	return { backend, upstream };
}

export function gmailContractFixture(mode: AccountMode): ChannelContractFixture {
	const { backend, upstream } = gmailMailbox(mode);
	const message = (providerId: string): EmailMessageChange => {
		const { threadId, internalDate, labelIds, raw } = backend.message(providerId);
		const sizeBytes = raw.byteLength;
		return { kind: "email.message", providerId, threadId, internalDate, labelIds, sizeBytes };
	};
	const inline = (raw: Uint8Array) => ({ base64: Buffer.from(raw).toString("base64url") });
	const messages = [{ kind: "email" as const, providerId: "question" }];
	const labelIds = ["Label_1"];
	const mutation = (request: MutateRequest, expected: string[]) => ({
		arguments: request,
		observe: () => [...backend.message("question").labelIds].sort(),
		expected,
	});
	return {
		upstreams: [upstream],
		account: { id: ACCOUNT, mode },
		sync: {
			since: NOW - 30 * 86_400_000,
			initial: [message("question")],
			addDelta() {
				backend.setLabels("question", ["INBOX"]);
				backend.addMessage({
					id: "second",
					threadId: THREAD,
					raw: question,
					labelIds: ["INBOX", "UNREAD"],
					internalDate: NOW,
				});
				const { providerId, threadId, labelIds } = message("question");
				return [{ kind: "email.labels", providerId, threadId, labelIds }, message("second")];
			},
			expireCursor() {
				backend.setLabels("question", ["INBOX", "STARRED"]);
				backend.setLabels("question", ["INBOX"]);
				backend.expireHistory(backend.historyId);
			},
			resync: () => [message("question"), message("second")],
		},
		body: {
			message: { kind: "email", providerId: "question" },
			expected: { ...message("question"), raw: inline(question) },
		},
		send: {
			rendered,
			expectedMessage: { kind: "email", providerId: "sent_1" },
			reconcile: {
				arguments: {
					attemptAt: NOW,
					target: { kind: "email", threadId: THREAD, rfc822MessageId: REPLY_ID },
				},
				expected: {
					candidates: [
						{
							kind: "email.message",
							providerId: "sent_1",
							threadId: THREAD,
							internalDate: NOW,
							labelIds: ["SENT"],
							sizeBytes: reply.byteLength,
							raw: inline(reply),
						},
					],
					complete: true,
				},
			},
		},
		...(mode === "full"
			? {
					mutations: [
						mutation({ op: "archive", messages }, ["UNREAD"]),
						mutation({ op: "unarchive", messages }, ["INBOX", "UNREAD"]),
						mutation({ op: "read", messages }, ["INBOX"]),
						mutation({ op: "unread", messages }, ["INBOX", "UNREAD"]),
						mutation({ op: "label", messages, labelIds }, ["INBOX", "Label_1", "UNREAD"]),
						mutation({ op: "unlabel", messages, labelIds }, ["INBOX", "UNREAD"]),
					],
				}
			: {}),
		errors: [
			{
				name: "channel_body_fetch",
				arguments: { message: { kind: "email", providerId: "missing" } },
				code: "NOT_FOUND",
			},
			{
				name: "channel_sync",
				arguments: { mode: "delta", cursor: "another-cursor" },
				code: "CURSOR_EXPIRED",
			},
			{
				name: "channel_sync",
				arguments: { mode: "selected", work: { kind: "slack.catalog" } },
				code: "UNSUPPORTED",
			},
			{
				name: "channel_send_reconcile",
				arguments: { attemptAt: NOW, target: { kind: "chat", channelId: "C1" } },
				code: "UNSUPPORTED",
			},
			{
				name: "channel_probe",
				arguments: {},
				code: "RATE_LIMITED",
				retryAfterMs: 120_000,
				prepare: () => backend.faults.add({ kind: "rate-limit", retryAfter: 120 }),
			},
		],
	};
}
