import type { ApiScheduledSend } from "@draftyak/client";
import type { OutboxState } from "@draftyak/protocol/entities/outbox";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { type ReactElement, useEffect, useId, useState, useSyncExternalStore } from "react";
import { SendSteps } from "../approvals/SendSteps.tsx";
import type { SendApprovals } from "../approvals/send-approvals.ts";
import { useKeptFocus } from "../approvals/use-kept-focus.ts";
import { REFUSALS } from "../composer/SendRequestPanel.tsx";
import { buildScheduledViewModel, type ScheduledRow } from "../scheduling/scheduled-view-model.ts";
import type { OwnerSettingsEdit } from "../settings/OwnerSettingsField.tsx";
import type { SchedulingNoticeController } from "./notice-controller.ts";
import { ScheduleSendForm } from "./ScheduleSendForm.tsx";
import { AvailabilityLine } from "./SchedulingNotice.tsx";
import { SendTimeText, useDisplayClock } from "./SendTimeText.tsx";
import { LATENESS_LABELS } from "./schedule-options.ts";
import {
	mayHaveGoneOut,
	type ScheduledAction,
	type ScheduledSendsController,
	type ScheduledSendsSnapshot,
	type SendApprovalProblem,
} from "./scheduled-sends-controller.ts";
import { relativeTime } from "./send-times.ts";
import "./desktop-scheduling.css";

export interface DesktopScheduledViewProps {
	readonly controller: ScheduledSendsController;
	readonly notice: SchedulingNoticeController;
	readonly settings: OwnerSettingsEdit;
	/** Limits what is shown to one account. */
	readonly accountId?: string;
	/** Leads from a message that waits to the window that approves it, and takes an approved one back. */
	readonly approvals?: SendApprovals;
	readonly onOpenDraft?: (draftId: string) => void;
}

type Hold = NonNullable<ApiScheduledSend["hold"]>;
type Panel = Readonly<{ outboxId: string; kind: "reschedule" | "send_now" }>;

const HOLDS: Readonly<Record<Hold["kind"], string>> = {
	skew: "the clocks of the hub and the mail or chat service differ by more than two minutes",
	clock: "the time couldn't be confirmed with the mail or chat service",
	read: "the conversation couldn't be checked for changes",
	account: "the account can't send at the moment",
	preflight: "the account check before sending failed",
	data: "the saved message couldn't be read for sending",
};

function Destination({ send }: { readonly send: ApiScheduledSend }): ReactElement {
	const { destination, destinationTruncated, moreRecipients } = send.summary;
	return (
		<>
			<bdi>
				{destination}
				{destinationTruncated && "…"}
			</bdi>
			{moreRecipients > 0 && ` and ${moreRecipients} more`}
		</>
	);
}

const PROBLEMS: Readonly<Record<SendApprovalProblem, string>> = {
	...REFUSALS,
	changed:
		"The draft was changed after you planned this message. Open the draft, look at it and ask there.",
	refused: "The hub refused to prepare it. Open the draft and ask there.",
	unknown:
		"The hub didn't answer, so it isn't clear whether it took the new request. Trying again repeats the same request and adds no second one.",
};

/** What became of the message that an action asked to approve again. */
function requestedText({
	intent,
	item,
}: ScheduledAction): readonly [before: string, after: string] {
	switch (item?.state) {
		case "APPROVED":
		case "SCHEDULED":
			return ["The message to ", " is approved."];
		case "SENDING":
		case "RETRY_WAIT":
			return ["The message to ", " is on its way."];
		case "UNKNOWN":
			return ["The hub doesn't know yet whether the message to ", " was sent."];
		case "SENT":
			return ["The message to ", " was sent."];
		case "FAILED":
			return ["Sending the message to ", " failed. It is back in your drafts."];
		case "CANCELLED":
			return ["The message to ", " was taken back. It is back in your drafts."];
		case "REJECTED":
			return ["You refused the message to ", ", so it won't be sent. It is back in your drafts."];
		case "SUPERSEDED":
			return ["The draft of the message to ", " was changed, so it won't be sent as it was."];
		case "EXPIRED":
			return ["The message to ", " wasn't approved in time. It is back in your drafts."];
		case "NEEDS_REAPPROVAL":
			return mayHaveGoneOut(item.state, item.stateReason)
				? [
						"The message to ",
						" may have gone out. Check the conversation before you send it again.",
					]
				: ["The message to ", " wasn't sent and needs a new approval. It is back in your drafts."];
		default:
			return intent === "send_now"
				? ["The message to ", " is a draft again. It goes out only after you approve it."]
				: ["The message to ", " is a draft again. Its new time counts only after you approve it."];
	}
}

function actionText(action: ScheduledAction): readonly [before: string, after: string] {
	switch (action.status) {
		case "cancelling":
			return ["Cancelling the message to ", "."];
		case "requesting":
			return ["The message to ", " no longer has a schedule. Opening its approval."];
		case "cancelled":
			return ["The message to ", " won't be sent. It is back in your drafts."];
		case "approval_requested":
			return requestedText(action);
		case "scheduled_again":
			return ["The message to ", " was approved again. The list below shows its current state."];
		case "may_have_gone_out":
			return [
				"The message to ",
				" may already have gone out. Check the conversation before you schedule or send it again.",
			];
		case "too_late":
			if (action.state === "SENT") return ["The message to ", " was already sent."];
			if (action.state === "FAILED")
				return ["Sending the message to ", " already failed. Nothing was changed."];
			return ["Sending the message to ", " has already started, so it can't be cancelled."];
		case "missing":
			return ["The hub no longer lists the message to ", ". Nothing was changed."];
		case "unconfirmed":
			return [
				"DraftYak couldn't confirm that the message to ",
				" was cancelled. It may still go out.",
			];
		case "approval_failed":
			return [
				"The message to ",
				" no longer has a schedule, but its approval couldn't be opened. It is in your drafts and won't be sent until you approve it.",
			];
	}
}

const RUNNING: readonly ScheduledAction["status"][] = ["cancelling", "requesting"];
const IN_DRAFTS: readonly ScheduledAction["status"][] = ["cancelled", "approval_failed"];
const REPEATABLE: readonly ScheduledAction["status"][] = ["unconfirmed", "approval_failed"];
const FINE: readonly ScheduledAction["status"][] = [
	...RUNNING,
	"cancelled",
	"approval_requested",
	"scheduled_again",
];
/** Approved, and not over yet. Its draft can't be changed meanwhile. */
const HELD: readonly OutboxState[] = ["APPROVED", "SCHEDULED", "SENDING", "RETRY_WAIT", "UNKNOWN"];

function ActionReport({
	action,
	controller,
	approvals,
	ownerZone,
	onOpenDraft,
}: Pick<DesktopScheduledViewProps, "controller" | "approvals" | "onOpenDraft"> & {
	readonly action: ScheduledAction;
	readonly ownerZone: string;
}): ReactElement {
	const [before, after] = actionText(action);
	const { draftId } = action.send.item;
	const { item, problem, status } = action;
	const state = item?.state ?? "PENDING_APPROVAL";
	const live = state === "PENDING_APPROVAL" || HELD.includes(state);
	const inDrafts =
		status === "approval_requested"
			? !HELD.includes(state) && state !== "SENT"
			: IN_DRAFTS.includes(status);
	const bad = state === "FAILED" || state === "NEEDS_REAPPROVAL";
	const role = FINE.includes(status) && !bad ? "status" : "alert";
	return (
		<div className="desktop-scheduling__report" data-action-status={action.status}>
			{/* A new element makes screen readers announce a problem that replaces progress. */}
			<p key={role} role={role}>
				{before}
				<Destination send={action.send} />
				{after}
			</p>
			{problem !== null && <p>{PROBLEMS[problem]}</p>}
			{approvals !== undefined && item !== null && live && (
				<SendSteps approvals={approvals} item={item} ownerZone={ownerZone} />
			)}
			{REPEATABLE.includes(status) && problem !== "changed" && (
				<button type="button" onClick={() => void controller.retry()}>
					Try again
				</button>
			)}
			{onOpenDraft !== undefined && inDrafts && (
				<button type="button" onClick={() => onOpenDraft(draftId)}>
					Open the draft
				</button>
			)}
			{!RUNNING.includes(action.status) && (
				<button type="button" onClick={() => controller.dismiss()}>
					Dismiss
				</button>
			)}
		</div>
	);
}

/** One saved send. Its buttons ask the hub; nothing here sends or changes an approved time. */
function SendRow({
	send,
	row,
	now,
	panel,
	setPanel,
	disabled,
	scheduling,
	controller,
	notice,
	settings,
	onOpenDraft,
}: Omit<DesktopScheduledViewProps, "accountId" | "approvals"> & {
	readonly send: ApiScheduledSend;
	readonly row: ScheduledRow;
	readonly now: number;
	readonly panel: Panel["kind"] | null;
	readonly setPanel: (panel: Panel | null) => void;
	readonly disabled: boolean;
	readonly scheduling: NonNullable<ScheduledSendsSnapshot["list"]>["scheduling"];
}): ReactElement {
	const { item, summary, hold, inConversation, accountMode } = send;
	const { schedule } = summary;
	const waiting = item.state === "SCHEDULED";
	const voided = item.state === "NEEDS_REAPPROVAL";
	const changeable = (waiting || voided) && accountMode === "full";
	const open = changeable ? panel : null;
	const consequence = waiting
		? "Continuing cancels the current schedule first. Without a new approval the message stays in your drafts."
		: "The earlier approval no longer counts.";

	function toggle(kind: Panel["kind"]): void {
		setPanel(open === kind ? null : { outboxId: item.id, kind });
	}

	return (
		<li>
			<h4>
				<Destination send={send} />
			</h4>
			<p>
				<strong>{row.stateLabel}</strong>
				{row.reasonLabel !== undefined && `: ${row.reasonLabel}`}
			</p>
			{voided && (
				<p>
					{mayHaveGoneOut(item.state, item.stateReason)
						? "It may already have gone out. Check the conversation before you approve it again. Without your new approval it won't be sent again."
						: "It wasn't sent, and it won't be without your new approval."}
				</p>
			)}
			{!waiting && !voided && <p>Sending has already started, so it can't be cancelled.</p>}
			{accountMode === "read_only" && (
				<p>This account is read-only, so nothing new can be scheduled or sent from it.</p>
			)}
			{hold !== null && (
				<p>
					On hold (started {relativeTime(hold.since, now)}): {HOLDS[hold.kind]}. It goes out only if
					that clears in time.
				</p>
			)}
			<dl>
				<dt>{voided ? "Was planned for" : "Goes out"}</dt>
				<dd>
					<SendTimeText instant={schedule.notBefore} ownerZone={schedule.zone} now={now} />
				</dd>
				{!voided && (
					<>
						<dt>At the latest</dt>
						<dd>
							Up to {LATENESS_LABELS.get(schedule.latenessSec)} later,{" "}
							<SendTimeText instant={summary.deliverBy} ownerZone={schedule.zone} now={now} />
						</dd>
					</>
				)}
				{!voided && inConversation && (
					<>
						<dt>If a new reply arrives first</dt>
						<dd>{schedule.holdIfNewInbound ? "It isn't sent" : "It is still sent"}</dd>
					</>
				)}
			</dl>
			{waiting && (
				<button type="button" disabled={disabled} onClick={() => void controller.cancel(item.id)}>
					Cancel and return to draft
				</button>
			)}
			{voided && onOpenDraft !== undefined && (
				<button type="button" onClick={() => onOpenDraft(item.draftId)}>
					Open the draft
				</button>
			)}
			{changeable &&
				(["reschedule", "send_now"] as const).map((kind) => (
					<button
						key={kind}
						type="button"
						disabled={disabled}
						aria-expanded={open === kind}
						onClick={() => toggle(kind)}
					>
						{kind === "reschedule" ? "Reschedule" : "Send now"}
					</button>
				))}
			{open === "reschedule" && (
				<ScheduleSendForm
					settings={settings}
					scheduling={scheduling}
					notice={notice}
					accountMode={accountMode}
					isReply={inConversation}
					initial={schedule}
					disabled={disabled}
					onBack={() => setPanel(null)}
					onRequestApproval={(next: ScheduleAt) => {
						setPanel(null);
						void controller.reschedule(item.id, next);
					}}
				>
					<p>{consequence}</p>
				</ScheduleSendForm>
			)}
			{open === "send_now" && (
				<div>
					<p>{consequence} It goes out only after you approve it with your PIN.</p>
					<button
						type="button"
						disabled={disabled}
						onClick={() => {
							setPanel(null);
							void controller.sendNow(item.id);
						}}
					>
						Continue to approval
					</button>
					<button type="button" onClick={() => setPanel(null)}>
						Back
					</button>
				</div>
			)}
		</li>
	);
}

/** The owner's scheduled sends by account, as the hub has them saved. */
export function DesktopScheduledView({
	controller,
	notice,
	settings,
	accountId,
	approvals,
	onOpenDraft,
}: DesktopScheduledViewProps): ReactElement {
	const id = useId();
	const now = useDisplayClock();
	const keptFocus = useKeptFocus();
	const { list, reading, action } = useSyncExternalStore(
		controller.subscribe,
		controller.getSnapshot,
	);
	const [panel, setPanel] = useState<Panel | null>(null);
	useEffect(() => {
		if (controller.getSnapshot().reading === "idle") void controller.load();
	}, [controller]);
	const sends = new Map(list?.sends.map((send) => [send.item.id, send]));
	const model =
		list === null
			? null
			: buildScheduledViewModel(
					list.sends.map(({ item }) => item),
					settings.zone,
					list.scheduling,
					accountId,
					Object.fromEntries(list.sends.map(({ summary }) => [summary.accountId, summary.alias])),
				);
	return (
		<section
			aria-labelledby={`${id}-heading`}
			aria-busy={reading === "running"}
			className="desktop-scheduling__sends"
			{...keptFocus}
		>
			<h2 id={`${id}-heading`}>Scheduled messages</h2>
			<AvailabilityLine scheduling={list?.scheduling ?? null} />
			{list?.scheduling.syncPaused === true && (
				<p>Sync is paused. That doesn't pause scheduled messages.</p>
			)}
			{action !== null && (
				<ActionReport
					action={action}
					controller={controller}
					ownerZone={settings.zone}
					{...(approvals === undefined ? {} : { approvals })}
					{...(onOpenDraft === undefined ? {} : { onOpenDraft })}
				/>
			)}
			{reading === "failed" && (
				<p role="alert">
					{list === null
						? "Your scheduled messages couldn't be loaded."
						: "This list couldn't be refreshed and may be out of date."}
				</p>
			)}
			{list === null && reading !== "failed" && (
				<p role="status">Loading your scheduled messages.</p>
			)}
			<button type="button" disabled={reading === "running"} onClick={() => void controller.load()}>
				Refresh
			</button>
			{list?.holdsKnown === false && (
				<p>The hub can't tell at the moment whether any of these messages is on hold.</p>
			)}
			{list?.complete === false && <p>There are more scheduled messages than this list shows.</p>}
			{list !== null && model?.groups.length === 0 && <p>No scheduled messages.</p>}
			{list !== null &&
				model?.groups.map((group, index) => (
					<section key={group.accountId} aria-labelledby={`${id}-account-${index}`}>
						<h3 id={`${id}-account-${index}`}>{group.label}</h3>
						<ul>
							{group.rows.map((row) => {
								const send = sends.get(row.outboxId);
								return send === undefined ? null : (
									<SendRow
										key={row.outboxId}
										send={send}
										row={row}
										now={now}
										panel={panel?.outboxId === row.outboxId ? panel.kind : null}
										setPanel={setPanel}
										disabled={action !== null && RUNNING.includes(action.status)}
										scheduling={list.scheduling}
										controller={controller}
										notice={notice}
										settings={settings}
										{...(onOpenDraft === undefined ? {} : { onOpenDraft })}
									/>
								);
							})}
						</ul>
					</section>
				))}
		</section>
	);
}
