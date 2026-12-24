import "../src/app/jitless-schemas.ts";
import type { SendReview } from "@draftyak/protocol/device-api";
import { Account } from "@draftyak/protocol/entities/account";
import { OutboxItem } from "@draftyak/protocol/entities/outbox";
import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { createRoot } from "react-dom/client";
import { ReviewView } from "../src/approvals/ReviewView.tsx";
import { createReviewController } from "../src/approvals/review-controller.ts";
import { asked, ReplyScreen } from "./reply-screen.tsx";
import "./fixture.css";

/** What the hub knows about the one send that the owner approved for a chosen time. */
export interface HubForTest {
	/** The time in which it could go out is over, and it didn't. */
	readonly missed: boolean;
	/** Null while the hub can't say how it schedules. */
	readonly scheduling: SchedulingStatus | null;
}
export interface SchedulingFixture {
	/** Goes from the reply, which the page opens with, to the review. */
	showReview(): void;
	/** Something changes at the hub, and the page hears of it. */
	change(hub: Partial<HubForTest>): Promise<void>;
	/** Every send that the page asked for, and everything that the review read or passed on. */
	readonly asked: readonly string[];
}
declare global {
	interface Window {
		readonly scheduling: SchedulingFixture;
	}
}

const id = (value: number): string => String(value).padStart(26, "0");
const ACCOUNT = id(20);
const DRAFT = id(40);
const OWNER = id(90);
const ZONE = "America/Chicago";
/** 01:30 in the owner's zone, half an hour before its clocks go forward. */
const NOT_BEFORE = Date.UTC(2026, 2, 8, 7, 30);
const LATENESS_SEC = 3600;
const CONTENT_HASH = "a".repeat(64);
const FLAGS_HASH = "b".repeat(64);

let hub: HubForTest = {
	missed: false,
	scheduling: { mode: "sidecar", scheduler: "running", syncPaused: false },
};

function approvedSend(): OutboxItem {
	return OutboxItem.parse({
		id: id(60),
		accountId: ACCOUNT,
		draftId: DRAFT,
		rev: 1,
		proposedBy: { kind: "owner", id: OWNER },
		contentHash: CONTENT_HASH,
		flagsHash: FLAGS_HASH,
		notBefore: NOT_BEFORE,
		deliverBy: NOT_BEFORE + LATENESS_SEC * 1000,
		requiredApprovals: 1,
		createdAt: 1,
		updatedAt: 2,
		state: hub.missed ? "NEEDS_REAPPROVAL" : "SCHEDULED",
		stateReason: hub.missed ? "missed" : null,
	});
}

function reviewOf(item: OutboxItem): SendReview {
	return {
		id: item.id,
		snapshot: {
			v: 1,
			hub: "c".repeat(64),
			epoch: 1,
			outbox: item.id,
			account: item.accountId,
			conversation: null,
			kind: "email",
			email: {
				from: "owner@example.invalid",
				to: ["recipient@example.invalid"],
				cc: [],
				bcc: [],
				subject: "DYTEST subject",
				references: [],
			},
			body: { text: "DYTEST body", footer: "" },
			attachments: [],
			schedule: {
				kind: "at",
				notBefore: NOT_BEFORE,
				zone: ZONE,
				localWallTime: "2026-03-08T01:30-06:00",
				latenessSec: LATENESS_SEC,
				holdIfNewInbound: true,
			},
			source: { draft: item.draftId, rev: item.rev, authors: [{ kind: "owner", id: OWNER }] },
		},
		contentHash: item.contentHash,
		flags: [],
		flagsHash: item.flagsHash,
		state: item.state,
		stateReason: item.stateReason,
		requiredUsers: [OWNER],
		expiresAt: NOT_BEFORE,
	};
}

const review = createReviewController({
	client: {
		async pageOutboxItems(accountId) {
			asked.push("proposals");
			return { accountId, items: [approvedSend()], nextBefore: null };
		},
	},
	async readReview(outboxId) {
		asked.push(`review ${outboxId}`);
		return reviewOf(approvedSend());
	},
	async readScheduling() {
		asked.push("scheduling");
		if (hub.scheduling === null) throw new Error("DYTEST unknown status");
		return hub.scheduling;
	},
});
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

const element = document.getElementById("root");
if (element === null) throw new Error("DYTEST missing fixture root");
const root = createRoot(element);
const fixture: SchedulingFixture = {
	showReview: () =>
		root.render(
			<>
				<h1>DYTEST scheduling</h1>
				<ReviewView
					account={account}
					controller={review}
					ownerZone={ZONE}
					onInspectScheduled={({ outboxId }) => asked.push(`inspect ${outboxId}`)}
				/>
			</>,
		),
	change(next) {
		hub = { ...hub, ...next };
		return review.refetch(new AbortController().signal);
	},
	asked,
};
Object.defineProperty(window, "scheduling", { value: fixture });
root.render(
	<>
		<h1>DYTEST scheduling</h1>
		<ReplyScreen />
	</>,
);
