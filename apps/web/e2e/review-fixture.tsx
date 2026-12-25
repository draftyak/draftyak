import type { SendReview } from "@draftyak/protocol/device-api";
import type { DraftRevision as Revision } from "@draftyak/protocol/entities/draft";
import type { OutboxItem as Proposal } from "@draftyak/protocol/entities/outbox";
import type { Flag } from "@draftyak/protocol/flags";
import type { ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as z from "zod";
import "./fixture.css";

export interface ShownReview {
	/** The view reads its proposals from a hub, and the workspace in it is given them. */
	readonly screen: "composer" | "reply" | "view" | "workspace";
	/** One line that replaces every free text of the draft and of the proposals. */
	readonly text?: string;
	/** An approved send holds the draft. */
	readonly held?: boolean;
	readonly queue?: "ready" | "loading" | "error";
}
export interface ReviewFixture {
	show(review: ShownReview): void;
	/** Somebody begins a newer reply to the open conversation, and the page hears of it. */
	beginReply(): void;
	/** An event arrives, and the view reads everything again. */
	refresh(): void;
	/** What the view still waits for. */
	readonly open: readonly string[];
	/** The hub answers all of that, or fails. */
	answer(ok: boolean): void;
	/** What the page asked for. */
	readonly asked: readonly string[];
}
declare global {
	interface Window {
		readonly review: ReviewFixture;
	}
}

z.config({ jitless: true });
const [
	{ Account },
	{ Draft, DraftRevision },
	{ OutboxItem },
	{ ReviewView },
	{ createReviewController },
	{ ReviewWorkspace },
	{ DraftComposer },
	{ asked, beginReply, ReplyScreen },
] = await Promise.all([
	import("@draftyak/protocol/entities/account"),
	import("@draftyak/protocol/entities/draft"),
	import("@draftyak/protocol/entities/outbox"),
	import("../src/approvals/ReviewView.tsx"),
	import("../src/approvals/review-controller.ts"),
	import("../src/approvals/ReviewWorkspace.tsx"),
	import("../src/composer/DraftComposer.tsx"),
	import("./reply-screen.tsx"),
	// The composer takes its word breaks and its focus ring from the inbox around it.
	import("../src/inbox/inbox-workspace.css"),
]);

const id = (value: number): string => String(value).padStart(26, "0");
const ACCOUNT = id(20);
const DRAFT = id(40);
const OWNER = id(90);
const NOT_BEFORE = Date.UTC(2030, 0, 15, 17, 45);

const files = (text: string) =>
	[`${text.slice(0, 200)} one`, "two.txt"].map((filename, at) => ({
		filename,
		contentType: "text/plain",
		size: at + 4,
		sha256: "d".repeat(64),
	}));

const REVISIONS: readonly {
	readonly author: Revision["author"]["kind"];
	readonly word: string;
	readonly flags: readonly Flag[];
}[] = [
	{ author: "ai", word: "first", flags: [{ code: "AGENT_AUTHORED", severity: "ack" }] },
	{ author: "agent", word: "second", flags: [] },
	{
		author: "owner",
		word: "third",
		flags: [
			{ code: "NEW_RECIPIENT", severity: "ack" },
			{ code: "TOOL_INSTRUCTIONS", severity: "advisory" },
			{ code: "TOOL_CONTEXT_USED", severity: "info" },
		],
	},
];

function revision(rev: number, text: string | undefined): Revision {
	const { author = "owner", word = "", flags = [] } = REVISIONS[rev - 1] ?? {};
	const latest = rev === REVISIONS.length;
	return DraftRevision.parse({
		draftId: DRAFT,
		rev,
		author: { kind: author, id: id(90 + rev) },
		content: {
			channel: "email",
			to: ["recipient@example.invalid"],
			cc: [],
			bcc: [],
			subject: text ?? "DYTEST reply",
			body:
				text === undefined
					? `Hello,\n\nthis is the ${word} version.\n\nBye`
					: // The two versions share no start and no end, so the whole text is marked as changed.
						latest
						? `${rev} ${text}`
						: `${text} ${rev}`,
			attachments: files(text ?? "file").map((file, at) => ({ ...file, blobId: id(50 + at) })),
		},
		contentSha256: String(rev).repeat(64),
		flags: text === undefined ? flags : flags.map((flag) => ({ ...flag, detail: text })),
		createdAt: rev,
	});
}

function proposal(value: number, fields: Partial<Record<keyof Proposal, unknown>> = {}): Proposal {
	return OutboxItem.parse({
		id: id(value),
		accountId: ACCOUNT,
		draftId: DRAFT,
		rev: REVISIONS.length,
		proposedBy: { kind: "owner", id: OWNER },
		contentHash: "a".repeat(64),
		flagsHash: "b".repeat(64),
		notBefore: null,
		deliverBy: null,
		requiredApprovals: 1,
		createdAt: 1,
		updatedAt: 2,
		state: "PENDING_APPROVAL",
		stateReason: null,
		...fields,
	});
}

function reviewOf(item: Proposal, kind: "email" | "chat", text: string): SendReview {
	const common = {
		v: 1,
		hub: "c".repeat(64),
		epoch: 1,
		outbox: item.id,
		account: item.accountId,
		body: { text: `${text} body`, footer: `${text} footer` },
		schedule: { kind: "now" },
		source: { draft: item.draftId, rev: item.rev, authors: [{ kind: "owner", id: OWNER }] },
	} as const;
	return {
		id: item.id,
		snapshot:
			kind === "email"
				? {
						...common,
						conversation: null,
						kind,
						email: {
							from: "owner@example.invalid",
							to: ["recipient@example.invalid"],
							cc: [],
							bcc: [],
							subject: `${text} subject`,
							references: [],
						},
						attachments: files(text),
					}
				: {
						...common,
						conversation: id(10),
						kind,
						chat: {
							channelId: "C123",
							channelName: `${text} channel`,
							channelType: "public",
							external: false,
							memberCount: 4,
							broadcast: false,
						},
						attachments: [],
					},
		contentHash: item.contentHash,
		flags: [{ code: "EXTERNAL_LINK", severity: "ack", detail: text }],
		flagsHash: item.flagsHash,
		state: item.state,
		stateReason: item.stateReason,
		requiredUsers: [OWNER],
		expiresAt: NOT_BEFORE,
	};
}

function Composer({ text, held }: ShownReview): ReactElement {
	const current = revision(REVISIONS.length, text);
	return (
		<div className="inbox-workspace">
			<section className="inbox-workspace__composer" aria-label="Reply draft">
				<DraftComposer
					draft={Draft.parse({
						id: DRAFT,
						accountId: ACCOUNT,
						conversationId: id(10),
						rev: current.rev,
						state: "open",
						createdAt: 1,
						updatedAt: 3,
					})}
					currentRevision={current}
					history={[revision(1, text), revision(2, text)]}
					outboxItems={held === true ? [proposal(60, { state: "APPROVED" })] : []}
					onEditIntent={(intent) => {
						asked.push(JSON.stringify(intent));
					}}
					sourceBodyDisclosure={<p>{text ?? "DYTEST source"}</p>}
				/>
			</section>
		</div>
	);
}

const account = Account.parse({
	channel: "email",
	id: ACCOUNT,
	userId: OWNER,
	alias: "dytest-work",
	address: "owner@example.invalid",
	mode: "full",
	status: "active",
	deletionDeadline: null,
	historyLimitDays: 30,
	disclosureVersion: 1,
	createdAt: 1,
	pluginInstanceId: id(99),
});
const email = proposal(1);
const chat = proposal(2, { state: "NEEDS_REAPPROVAL", stateReason: "not_found" });
const scheduledSend = proposal(11, { state: "SCHEDULED", notBefore: NOT_BEFORE });
const scheduling = { mode: "sidecar", scheduler: "running", syncPaused: false } as const;
const inspect = ({ outboxId }: { readonly outboxId: string }): void => {
	asked.push(`inspect ${outboxId}`);
};

/** What the view asked the hub, until a test lets the hub answer. */
const open = new Map<string, (ok: boolean) => void>();
function ask<Value>(what: string, value: Value): Promise<Value> {
	return new Promise((resolve, reject) => {
		open.set(what, (ok) => (ok ? resolve(value) : reject(new Error("DYTEST no answer"))));
	});
}
const controller = createReviewController({
	client: {
		pageOutboxItems: (accountId) =>
			ask("proposals", { accountId, items: [scheduledSend, email], nextBefore: null }),
	},
	readReview: (outboxId) => ask(`review ${outboxId}`, reviewOf(email, "email", "DYTEST")),
	readScheduling: () => ask("scheduling", scheduling),
});

function Workspace({ text = "DYTEST", queue = "ready" }: ShownReview): ReactElement {
	const items = [email, chat, proposal(3), proposal(4, { state: "SENT" })];
	return (
		<ReviewWorkspace
			account={account}
			queue={
				queue === "ready"
					? {
							accountId: ACCOUNT,
							status: queue,
							items,
							reviews: [reviewOf(email, "email", text), reviewOf(chat, "chat", text)],
						}
					: queue === "loading"
						? { accountId: ACCOUNT, status: queue }
						: { accountId: ACCOUNT, status: queue, onRetry: () => asked.push("retry") }
			}
			scheduled={{
				accountId: ACCOUNT,
				items: [
					scheduledSend,
					proposal(12, { state: "NEEDS_REAPPROVAL", stateReason: "restored", notBefore: 1 }),
				],
				ownerZone: "America/Chicago",
				scheduling,
				onInspect: inspect,
			}}
		/>
	);
}

function Page(review: ShownReview): ReactElement {
	return (
		<>
			<h1>DYTEST review</h1>
			{review.screen === "composer" && <Composer {...review} />}
			{review.screen === "reply" && <ReplyScreen />}
			{review.screen === "view" && (
				<ReviewView
					account={account}
					controller={controller}
					ownerZone="America/Chicago"
					onInspectScheduled={inspect}
				/>
			)}
			{review.screen === "workspace" && <Workspace {...review} />}
		</>
	);
}

const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing fixture root");
const root = createRoot(element);
const fixture: ReviewFixture = {
	show: (review) => flushSync(() => root.render(<Page {...review} />)),
	beginReply,
	refresh: () => void controller.refetch(new AbortController().signal).catch(() => {}),
	get open() {
		return [...open.keys()];
	},
	answer(ok) {
		const answers = [...open.values()];
		open.clear();
		for (const answer of answers) answer(ok);
	},
	asked,
};
Object.defineProperty(window, "review", { value: fixture });
fixture.show({ screen: "composer" });
