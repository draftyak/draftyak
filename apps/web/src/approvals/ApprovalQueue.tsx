import type { SendReview } from "@draftyak/protocol/device-api";
import { OutboxItem, type StateReason } from "@draftyak/protocol/entities/outbox";
import type { Schedule } from "@draftyak/protocol/snapshot";
import { type ReactElement, type ReactNode, useId } from "react";
import { FlagList } from "../composer/FlagList.tsx";
import { AttachmentName } from "../conversation/AttachmentName.tsx";
import { ScheduledTimestamp } from "../scheduling/ScheduledView.tsx";
import { displayTime } from "../scheduling/scheduled-view-model.ts";
import { proposalGroup, reviewMatches } from "./proposals.ts";
import { SendSteps } from "./SendSteps.tsx";
import type { SendApprovals } from "./send-approvals.ts";

export type MissingReview = "loading" | "failed" | "unchecked";

export interface ApprovalQueueProps {
	readonly items: readonly OutboxItem[];
	readonly reviews?: readonly SendReview[];
	/** Why a proposal has no review, by the proposal's id. */
	readonly missing?: Readonly<Record<string, MissingReview>>;
	readonly onRetryReview?: (outboxId: string) => void;
	readonly ownerZone?: string;
	/** Older proposals aren't loaded, so an empty queue isn't known to be empty. */
	readonly newestOnly?: boolean;
	/** Follows a proposal's element while it is on the page, and returns how to stop. */
	readonly watch?: (outboxId: string, element: Element) => () => void;
	/** Leads from a waiting proposal to the window that approves it, where the host has one. */
	readonly approvals?: SendApprovals | undefined;
}

interface DisplayAttachment {
	readonly key: string;
	readonly filename: string;
	readonly contentType: string;
	readonly size: number;
}

/** Null goes out as soon as it is approved. */
type DisplaySchedule = { readonly notBefore: number; readonly deliverBy: number } | null;

type DisplaySnapshot = {
	readonly body: { readonly text: string; readonly footer: string };
	readonly attachments: readonly DisplayAttachment[];
	readonly schedule: DisplaySchedule;
} & (
	| {
			readonly kind: "email";
			readonly email: {
				readonly from: string;
				readonly to: readonly string[];
				readonly cc: readonly string[];
				readonly bcc: readonly string[];
				readonly subject: string;
			};
	  }
	| {
			readonly kind: "chat";
			readonly chat: {
				readonly channelName: string;
				readonly channelType: string;
				readonly shared: boolean | undefined;
			};
	  }
);

interface ReviewDisplay {
	readonly snapshot: DisplaySnapshot;
	readonly flags: unknown;
}

const REASONS: Readonly<Record<StateReason, string>> = {
	missed: "Delivery window missed",
	new_reply: "New reply received",
	channel_changed: "Conversation changed",
	approver_revoked: "Approver revoked",
	credential_lost: "Credential unavailable",
	plugin_quarantined: "Plugin quarantined",
	policy: "Policy changed",
	restored: "The hub was restored from a backup",
	not_found: "The hub couldn't confirm whether it was sent",
};
const LOOK_FIRST =
	"Look among your sent messages before you send it again, so that it doesn't go out twice.";
/** Nobody knows whether these went out already. The others surely didn't. */
const MAY_BE_OUT: Readonly<Partial<Record<StateReason, string>>> = {
	restored: `The hub that you used before may have sent it or may still send it. ${LOOK_FIRST}`,
	not_found: `It may already have gone out. ${LOOK_FIRST}`,
};

function readItems(input: readonly OutboxItem[]): readonly OutboxItem[] | undefined {
	try {
		const items = input.map((item) => OutboxItem.parse(item));
		return new Set(items.map((item) => item.id)).size === items.length ? items : undefined;
	} catch {
		return undefined;
	}
}

function displayStrings(input: unknown): readonly string[] | undefined {
	if (!Array.isArray(input)) return undefined;
	const result: string[] = [];
	for (const value of input) {
		if (typeof value !== "string") return undefined;
		result.push(value);
	}
	return result;
}

function displaySchedule(schedule: Schedule): DisplaySchedule | undefined {
	if (schedule.kind === "now") return null;
	const { kind, notBefore, latenessSec } = schedule;
	if (kind !== "at" || !Number.isSafeInteger(notBefore) || !Number.isSafeInteger(latenessSec))
		return undefined;
	return { notBefore, deliverBy: notBefore + latenessSec * 1000 };
}

function captureDisplay(review: SendReview): ReviewDisplay | undefined {
	const snapshot = review.snapshot;
	const { text, footer } = snapshot.body;
	const rawAttachments = snapshot.attachments;
	const schedule = displaySchedule(snapshot.schedule);
	if (
		typeof text !== "string" ||
		typeof footer !== "string" ||
		!Array.isArray(rawAttachments) ||
		schedule === undefined
	)
		return undefined;
	const attachments: DisplayAttachment[] = [];
	const occurrences = new Map<string, number>();
	for (const file of rawAttachments) {
		if (file === null || typeof file !== "object") return undefined;
		const { filename, contentType, size } = file;
		if (
			typeof filename !== "string" ||
			typeof contentType !== "string" ||
			!Number.isSafeInteger(size) ||
			size < 0
		)
			return undefined;
		const identity = JSON.stringify([filename, contentType, size]);
		const occurrence = occurrences.get(identity) ?? 0;
		occurrences.set(identity, occurrence + 1);
		attachments.push({ key: `${identity}:${occurrence}`, filename, contentType, size });
	}
	const common = { body: { text, footer }, attachments, schedule };
	if (snapshot.kind === "email") {
		const email = snapshot.email;
		const { from, subject } = email;
		const to = displayStrings(email.to);
		const cc = displayStrings(email.cc);
		const bcc = displayStrings(email.bcc);
		if (typeof from !== "string" || typeof subject !== "string" || !to || !cc || !bcc)
			return undefined;
		return {
			snapshot: { ...common, kind: "email", email: { from, to, cc, bcc, subject } },
			flags: review.flags,
		};
	}
	if (snapshot.kind === "chat") {
		const { channelName, channelType, shared } = snapshot.chat;
		if (
			typeof channelName !== "string" ||
			!["dm", "group_dm", "public", "private"].includes(channelType) ||
			(shared !== undefined && typeof shared !== "boolean")
		)
			return undefined;
		return {
			snapshot: { ...common, kind: "chat", chat: { channelName, channelType, shared } },
			flags: review.flags,
		};
	}
	return undefined;
}

function matchingReview(
	item: OutboxItem,
	reviews: readonly SendReview[],
): ReviewDisplay | undefined {
	try {
		const matches = reviews.filter((review) => review.id === item.id);
		if (matches.length !== 1) return undefined;
		const review = matches[0];
		return review && reviewMatches(item, review) ? captureDisplay(review) : undefined;
	} catch {
		return undefined;
	}
}

function ScheduleRows({
	schedule,
	ownerZone,
}: {
	readonly schedule: DisplaySchedule;
	readonly ownerZone: string;
}): ReactElement {
	if (schedule === null)
		return (
			<>
				<dt>Send time</dt>
				<dd>As soon as you approve it</dd>
			</>
		);
	return (
		<>
			<dt>Not before</dt>
			<dd>
				<ScheduledTimestamp value={displayTime(schedule.notBefore, ownerZone).value} />
			</dd>
			<dt>Deliver by</dt>
			<dd>
				<ScheduledTimestamp value={displayTime(schedule.deliverBy, ownerZone).value} />
			</dd>
		</>
	);
}

const MISSING: Readonly<Record<MissingReview, string>> = {
	loading: "Loading the details.",
	failed: "The details couldn't be loaded.",
	unchecked: "The hub's answer doesn't fit this proposal, so it can't be checked here.",
};

/** The trusted window opens only what waits for its first approval. */
const ELSEWHERE: Readonly<Partial<Record<OutboxItem["state"], string>>> = {
	PENDING_APPROVAL: "The trusted window shows all of it.",
	NEEDS_REAPPROVAL: "Its text is in the reply that it came from.",
};

function MissingDetails({
	missing,
	headingId,
	onRetry,
	elsewhere,
}: {
	readonly missing: MissingReview | undefined;
	readonly headingId: string;
	readonly onRetry: (() => void) | undefined;
	/** Where the app shows the message, because this page can't get it on another try there. */
	readonly elsewhere: string | undefined;
}): ReactElement {
	if (elsewhere !== undefined && missing === "failed")
		return <p>This page can't show the message. {elsewhere}</p>;
	return (
		<>
			<p>{missing === undefined ? "Proposal details unavailable" : MISSING[missing]}</p>
			{(missing === "failed" || missing === "unchecked") && onRetry !== undefined && (
				<button type="button" aria-describedby={headingId} onClick={onRetry}>
					Try again
				</button>
			)}
		</>
	);
}

function Proposal({
	item,
	review,
	missing,
	ownerZone,
	onRetryReview,
	approvals,
}: {
	readonly item: OutboxItem;
	readonly review: ReviewDisplay | undefined;
	readonly missing: MissingReview | undefined;
	readonly ownerZone: string;
	readonly onRetryReview: ApprovalQueueProps["onRetryReview"];
	readonly approvals: ApprovalQueueProps["approvals"];
}): ReactElement {
	const headingId = useId();
	return (
		<article>
			<h3 id={headingId}>Draft revision {item.rev}</h3>
			<dl>
				<dt>Proposal</dt>
				<dd>
					<code>{item.id}</code>
				</dd>
				<dt>Draft</dt>
				<dd>
					<code>{item.draftId}</code>
				</dd>
				<dt>Account</dt>
				<dd>
					<code>{item.accountId}</code>
				</dd>
				<dt>Status</dt>
				<dd>{item.state === "NEEDS_REAPPROVAL" ? "Needs approval again" : "Pending approval"}</dd>
				<dt>Required approvals</dt>
				<dd>{item.requiredApprovals}</dd>
				{review !== undefined && (
					<ScheduleRows schedule={review.snapshot.schedule} ownerZone={ownerZone} />
				)}
			</dl>
			{item.state === "NEEDS_REAPPROVAL" && (
				<>
					<p>{REASONS[item.stateReason]}</p>
					<p>{MAY_BE_OUT[item.stateReason] ?? "It needs a new approval before it can go out."}</p>
				</>
			)}
			{review === undefined ? (
				<MissingDetails
					missing={missing}
					headingId={headingId}
					onRetry={onRetryReview && (() => onRetryReview(item.id))}
					elsewhere={approvals?.canOpen() ? ELSEWHERE[item.state] : undefined}
				/>
			) : (
				<section aria-label="Frozen proposal snapshot">
					<p>This is the proposal snapshot. Editing the draft does not change this content.</p>
					{review.snapshot.kind === "email" ? (
						<dl>
							<dt>From</dt>
							<dd>{review.snapshot.email.from}</dd>
							<dt>To</dt>
							<dd>{review.snapshot.email.to.join(", ")}</dd>
							<dt>Cc</dt>
							<dd>{review.snapshot.email.cc.join(", ") || "None"}</dd>
							<dt>Bcc</dt>
							<dd>{review.snapshot.email.bcc.join(", ") || "None"}</dd>
							<dt>Subject</dt>
							<dd>{review.snapshot.email.subject || "No subject"}</dd>
						</dl>
					) : (
						<p>
							Chat: {review.snapshot.chat.channelName}; {review.snapshot.chat.channelType};{" "}
							{review.snapshot.chat.shared === undefined
								? "sharing fact unavailable"
								: review.snapshot.chat.shared
									? "shared"
									: "not shared"}
						</p>
					)}
					<section aria-label="Proposal body">
						<pre dir="auto">{review.snapshot.body.text}</pre>
					</section>
					<section aria-label="Proposal footer">
						<pre dir="auto">{review.snapshot.body.footer}</pre>
					</section>
					{review.snapshot.attachments.length > 0 && (
						<ul aria-label="Proposal attachments">
							{review.snapshot.attachments.map((file) => (
								<li key={file.key}>
									<AttachmentName name={file.filename} />, {file.contentType}, {file.size}{" "}
									{file.size === 1 ? "byte" : "bytes"}
								</li>
							))}
						</ul>
					)}
					<FlagList flags={review.flags} />
				</section>
			)}
			{item.state === "PENDING_APPROVAL" && approvals?.canOpen() && (
				<SendSteps
					approvals={approvals}
					item={item}
					ownerZone={ownerZone}
					describedBy={headingId}
				/>
			)}
		</article>
	);
}

function QueueEntry({
	outboxId,
	watch,
	children,
}: {
	readonly outboxId: string;
	readonly watch: ApprovalQueueProps["watch"];
	readonly children: ReactNode;
}): ReactElement {
	return (
		<li ref={(element) => (element === null ? undefined : watch?.(outboxId, element))}>
			{children}
		</li>
	);
}

export function ApprovalQueue({
	items: input,
	reviews = [],
	missing = {},
	onRetryReview,
	ownerZone = "UTC",
	newestOnly = false,
	watch,
	approvals,
}: ApprovalQueueProps): ReactElement {
	const heading = useId();
	const items = readItems(input);
	if (items === undefined) return <p role="alert">Approval queue unavailable</p>;
	const pending = items.filter((item) => proposalGroup(item) === "waiting");
	return (
		<section className="approval-queue" aria-labelledby={heading}>
			<h2 id={heading}>Pending approval queue</h2>
			{pending.length === 0 ? (
				<p>
					{newestOnly
						? "None of the newest proposals awaits approval"
						: "No proposals awaiting approval"}
				</p>
			) : (
				<>
					<p>
						You approve a proposal in the trusted window of the desktop app
						{approvals?.canOpen() === false && ", on a computer that your hub has confirmed"}. This
						page can't approve or send anything.
					</p>
					<ul>
						{pending.map((item) => (
							<QueueEntry key={item.id} outboxId={item.id} watch={watch}>
								<Proposal
									item={item}
									review={matchingReview(item, reviews)}
									missing={Object.hasOwn(missing, item.id) ? missing[item.id] : undefined}
									ownerZone={ownerZone}
									onRetryReview={onRetryReview}
									approvals={approvals}
								/>
							</QueueEntry>
						))}
					</ul>
				</>
			)}
		</section>
	);
}
