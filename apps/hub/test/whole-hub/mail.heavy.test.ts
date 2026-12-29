import { existsSync } from "node:fs";
import type { SendReview } from "@draftyak/protocol/device-api";
import type {
	ConversationPage,
	DraftSendResult,
	MessageBody,
	MessagePage,
	ReplyDraftResult,
} from "@draftyak/protocol/inbox-api";
import { requiredAckCodes } from "@draftyak/protocol/statements";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AccountPage } from "../../src/accounts/records.ts";
import type { Box } from "./box.ts";
import type { GoogleOptions } from "./google.ts";
import type { Stage } from "./stage.ts";

let stage: Stage;
let box: Box;
beforeAll(async () => {
	const { buildStage } = await import("./stage.ts");
	stage = await buildStage();
}, 120_000);
afterEach(async () => {
	if (!box) return;
	await box.close();
	expect(existsSync(box.folder)).toBe(false);
});
afterAll(() => stage?.remove());

const CLEAN = { how: "exit 0", errors: "", output: [] };
const ANSWER = "Yes, noon is fine.\nSee you there!";

/** Asks until there is an answer. */
async function until<T>(ask: () => Promise<T | undefined>): Promise<T> {
	for (;;) {
		const found = await ask();
		if (found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}
/** A new mail in the made-up mailbox: a received one, or one that the owner sent with another program. */
function arrive(id: string, text: string, own = false): void {
	const people = ["DYTEST Sender <sender@mail.example>", "DYTEST Owner <owner@draftyak.example>"];
	const [from, to] = own ? people.toReversed() : people;
	const lines = [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: DYTEST ${id}`,
		`Message-ID: <${id}@mail.example>`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		text,
		"",
	];
	box.google.mailbox.addMessage({
		id,
		threadId: id,
		raw: Buffer.from(lines.join("\r\n")),
		labelIds: own ? ["SENT"] : ["INBOX", "UNREAD"],
		internalDate: Date.now() - 60_000,
	});
}
/** What Gmail was asked to send, as it got it. */
function sent(): Uint8Array[] {
	const { mailbox } = box.google;
	const mails: Uint8Array[] = [];
	for (let count = 1; ; count++) {
		try {
			mails.push(mailbox.message(`sent_${count}`).raw);
		} catch {
			return mails;
		}
	}
}

/** Starts a new hub, connects the mailbox with one mail in it and returns the account's id. */
async function connect(options?: GoogleOptions): Promise<string> {
	const { openBox } = await import("./box.ts");
	box = await openBox(stage, options);
	arrive("lunch", "Shall we meet at noon?");
	await box.step("the first start", () => box.start(stage.gmail));
	await box.step("pairing the app and choosing a PIN", () => box.pair());
	await box.step("approving the Gmail plugin", async () =>
		box.approve("plugin.install", await box.offered()),
	);
	const { accountId } = await box.step("signing in at Google", () => box.signIn());
	await box.step("approving the mailbox", () => box.approve("account.connect", [accountId]));
	return accountId;
}
/** The mailbox's conversations, once there are that many. */
const conversations = (accountId: string, count: number) =>
	until(async () => {
		const list = `/api/v1/conversations?accountId=${accountId}`;
		const page = await box.ok<ConversationPage>("GET", list);
		return page.conversations.length === count ? page.conversations : undefined;
	});

/** Which way each mail of the mailbox went, by its subject. */
async function directions(accountId: string): Promise<Record<string, string>> {
	const found: Record<string, string> = {};
	const list = `/api/v1/conversations?accountId=${accountId}`;
	for (const { id } of (await box.ok<ConversationPage>("GET", list)).conversations) {
		const { messages } = await box.ok<MessagePage>("GET", `/api/v1/conversations/${id}/messages`);
		for (const message of messages)
			if (message.channel === "email") found[message.subject.text] = message.direction;
	}
	return found;
}

/** The owner opens the only mail and answers it. Returns the item that waits for the approval. */
async function writeAnswer(accountId: string): Promise<string> {
	const [conversation] = await box.step("the mail's arrival", () => conversations(accountId, 1));
	const message = await box.step("the conversation", () =>
		until(async () => {
			const list = `/api/v1/conversations/${conversation?.id}/messages`;
			return (await box.ok<MessagePage>("GET", list)).messages[0];
		}),
	);
	const opened = await box.step("opening the mail", () =>
		until(async () => {
			const { status, value } = await box.call("GET", `/api/v1/messages/${message.id}/body`);
			return status === "200" ? (value as MessageBody) : undefined;
		}),
	);
	expect(opened.body.text).toBe("Shall we meet at noon?");

	return box.step("writing an answer", async () => {
		const started = await box.ok<ReplyDraftResult>(
			"POST",
			`/api/v1/messages/${message.id}/drafts`,
			{
				mode: "reply",
			},
		);
		if (started.outcome === "refused") throw new Error(`no answer: ${started.reason}`);
		const { draft, revision } = started.current;
		await box.ok("POST", `/api/v1/drafts/${draft.id}/revisions`, {
			expectedRev: revision.rev,
			content: { ...revision.content, body: ANSWER },
		});
		const asked = await box.ok<DraftSendResult>(
			"POST",
			`/api/v1/drafts/${draft.id}/send-requests`,
			{
				expectedRev: revision.rev + 1,
				schedule: { kind: "now" },
			},
		);
		if (asked.kind !== "waiting") throw new Error(`no send: ${JSON.stringify(asked)}`);
		return asked.item.id;
	});
}
const shownItem = (id: string) => box.ok<SendReview>("GET", `/device/v1/outbox/${id}/snapshot`);
/** The owner compares what will be sent and approves it with the PIN. */
async function approveAnswer(id: string): Promise<void> {
	const shown = await shownItem(id);
	expect(shown.snapshot).toMatchObject({ body: { text: ANSWER } });
	const flagsAcked = requiredAckCodes(shown.flags);
	const request = { kind: "approval.send.v1", id, flagsAcked } as const;
	await box.ok("POST", "/device/v1/approval/send", await box.sign(request, shown));
}
/** Waits until the hub knows that the answer is out. */
const known = (id: string) =>
	until(async () => {
		const { state } = await shownItem(id);
		if (state === "FAILED") throw new Error("the send failed");
		return state === "SENT" || undefined;
	});

it("shows the owner a new mail and sends the approved answer to it once", async () => {
	const { MAILBOX } = await import("./google.ts");
	const { parseMailCore } = await import("@draftyak/content/mail-parser");
	const accountId = await connect();
	const id = await writeAnswer(accountId);
	expect(sent()).toEqual([]);
	await box.step("approving the answer", () => approveAnswer(id));
	await box.step("the answer's way to Gmail", () => known(id));
	const [mail, ...others] = sent();
	expect(others).toEqual([]);
	const evidence = { provider: "generic", ownerAddresses: [] } as const;
	expect(await parseMailCore(mail ?? Buffer.alloc(0), evidence)).toMatchObject({
		from: [{ address: MAILBOX }],
		to: [{ address: "sender@mail.example" }],
		subject: "Re: DYTEST lunch",
		inReplyTo: "<lunch@mail.example>",
		body: { text: ANSWER },
	});
	// It keeps the computer awake until the answer is out.
	expect(await box.step("the first stop", () => box.stop())).toEqual({
		...CLEAN,
		output: [{ keepAwake: expect.any(Number) }, { keepAwake: null }],
	});

	arrive("dinner", "Or rather tonight?");
	arrive("dessert", "I'll bring something sweet.", true);
	await box.step("the second start", () => box.start());
	await box.step("the mail that came in between", () => conversations(accountId, 3));
	await box.step("which way each mail went", () =>
		vi.waitFor(
			async () =>
				expect(await directions(accountId)).toEqual({
					"DYTEST lunch": "inbound",
					"Re: DYTEST lunch": "outbound",
					"DYTEST dinner": "inbound",
					"DYTEST dessert": "outbound",
				}),
			{ timeout: 60_000, interval: 250 },
		),
	);
	expect(sent()).toHaveLength(1);
	expect(await box.step("the second stop", () => box.stop())).toEqual(CLEAN);
}, 600_000);

it("sends an answer once, also when it is killed before Gmail's answer arrives", async () => {
	const id = await writeAnswer(await connect());
	const taken = box.google.keepBack("/upload/gmail/v1/users/me/messages/send");
	await box.step("approving the answer", () => approveAnswer(id));
	await box.step("the answer's way to Gmail", () => taken);
	await box.step("the crash", () => box.kill());
	expect(sent()).toHaveLength(1);

	await box.step("the start after the crash", () => box.start());
	await box.step("the hub's look into the mailbox", () => known(id));
	expect(sent()).toHaveLength(1);
	expect(await box.step("the stop", () => box.stop())).toEqual(CLEAN);
}, 600_000);

it("reads the mailbox anew when Gmail has forgotten what changed in it", async () => {
	const accountId = await connect();
	await box.step("the mail's arrival", () => conversations(accountId, 1));
	expect(await box.step("the first stop", () => box.stop())).toEqual(CLEAN);

	const { mailbox, requests } = box.google;
	arrive("dinner", "Or rather tonight?");
	mailbox.deleteMessage("lunch");
	mailbox.expireHistory(mailbox.historyId);
	await box.step("the second start", () => box.start());
	await box.step("the mailbox as it is now", () =>
		until(async () => {
			const [row] = await conversations(accountId, 1);
			return (row?.channel === "email" && row.subject.text === "DYTEST dinner") || undefined;
		}),
	);
	expect(requests).toContainEqual(expect.stringMatching(/\/users\/me\/history\?.* 404$/));
	expect(await box.step("the second stop", () => box.stop())).toEqual(CLEAN);
}, 600_000);

it("tells the owner that Google has ended the sign-in", async () => {
	// Such a token has to be renewed before every use.
	const accountId = await connect({ accessTtlSeconds: 20 });
	await box.step("the mail's arrival", () => conversations(accountId, 1));
	const status = async () => {
		const { accounts } = await box.ok<AccountPage>("GET", "/api/v1/accounts");
		return accounts[0]?.account.status;
	};
	expect(await status()).toBe("active");
	box.google.oauth.enqueueTokenError({ error: "invalid_grant", grantType: "refresh_token" });
	await box.step("the hub's next look at the mailbox", () =>
		until(async () => (await status()) === "credential_lost" || undefined),
	);
	expect(await box.step("the stop", () => box.stop())).toEqual(CLEAN);
}, 600_000);
