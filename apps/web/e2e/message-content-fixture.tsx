import type { ParsedMail } from "@draftyak/content/mail";
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as z from "zod";
import "./fixture.css";

/** One message as the hub would hand it over. `heading` stands for every name around the body. */
export interface ShownMessage {
	readonly heading: string;
	readonly content: Pick<ParsedMail, "body" | "bodyRefusal">;
	readonly attachments: ParsedMail["attachments"];
}
export interface MessageContentFixture {
	show(message: ShownMessage): void;
	/** Answers the download that was asked for last. */
	answerDownload(accepted: boolean): void;
	/** What the page asked its owner for. */
	readonly asked: readonly string[];
}
declare global {
	interface Window {
		readonly messageContent: MessageContentFixture;
	}
}

z.config({ jitless: true });
const [{ Conversation }, { Message }, { ConversationView }, { MailAttachments }, { MessageBody }] =
	await Promise.all([
		import("@draftyak/protocol/entities/conversation"),
		import("@draftyak/protocol/entities/message"),
		import("../src/conversation/ConversationView.tsx"),
		import("../src/conversation/MailAttachments.tsx"),
		import("../src/conversation/MessageBody.tsx"),
	]);

const id = (value: number): string => String(value).padStart(26, "0");
const text = (value: string, length = 2000) => ({
	untrusted: true as const,
	text: [...value].slice(0, length).join(""),
});
const asked: string[] = [];
let answer = (_accepted: boolean): void => {};

function requestDownload(index: number): Promise<void> {
	asked.push(`download ${index}`);
	return new Promise((resolve, reject) => {
		answer = (accepted) => (accepted ? resolve() : reject(new Error("DYTEST refused")));
	});
}

function Page({ heading, content, attachments }: ShownMessage): ReactElement {
	const conversation = Conversation.parse({
		channel: "email",
		id: id(10),
		accountId: id(20),
		workspaceId: null,
		assigneeUserId: null,
		archived: false,
		read: false,
		lastMessageAt: 0,
		threadId: "thread-1",
		subject: text(heading),
		labelIds: [],
	});
	const message = Message.parse({
		channel: "email",
		id: id(30),
		accountId: conversation.accountId,
		conversationId: conversation.id,
		direction: "inbound",
		sentAt: 0,
		provenance: { via: "plugin", sourceId: id(99), receivedAt: 0 },
		providerRef: { messageId: "message-1", threadId: "thread-1" },
		from: [{ address: text("sender@example.invalid"), name: text(heading, 256) }],
		replyTo: [],
		to: [],
		cc: [],
		bcc: [],
		subject: text(heading),
		snippet: text(heading, 500),
		labelIds: [],
		dmarc: "none",
		attachments: [{ filename: text(heading, 256), contentType: "text/plain", size: 1 }],
	});
	return (
		<>
			<h1>DYTEST message content</h1>
			<ConversationView
				conversation={conversation}
				messages={{ status: "ready", items: [message] }}
				selectedMessageId={message.id}
				bodyPresentation={{
					messageId: message.id,
					status: "ready",
					content: (
						<>
							<MessageBody content={content} />
							<MailAttachments attachments={attachments} requestDownload={requestDownload} />
						</>
					),
				}}
				intents={{
					back: () => asked.push("back"),
					selectMessage: () => asked.push("select"),
					retry: () => asked.push("retry"),
				}}
			/>
		</>
	);
}

const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing fixture root");
const root = createRoot(element);
const fixture: MessageContentFixture = {
	show: (message) => flushSync(() => root.render(<Page {...message} />)),
	answerDownload: (accepted) => answer(accepted),
	asked,
};
Object.defineProperty(window, "messageContent", { value: fixture });
fixture.show({
	heading: "DYTEST message",
	content: {
		body: {
			text: "DYTEST body",
			removals: { hidden: 0, invisible: 0, quoted: 0, truncated: 0, uris: 0 },
			links: [],
			suspectedInstructions: false,
		},
	},
	attachments: [],
});
