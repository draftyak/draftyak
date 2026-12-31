import type { OutboxItem, OutboxState, StateReason } from "@draftyak/protocol/entities/outbox";
import type { SendRefusal } from "@draftyak/protocol/inbox-api";
import type { Schedule } from "@draftyak/protocol/snapshot";
import {
	type MouseEvent,
	type ReactElement,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { SendSteps } from "../approvals/SendSteps.tsx";
import type { SendApprovals } from "../approvals/send-approvals.ts";
import { useKeptFocus } from "../approvals/use-kept-focus.ts";
import { ScheduleTimeField, type ScheduleTimeSelection } from "../scheduling/ScheduleTimeField.tsx";
import { AUTHORS } from "./DraftHistory.tsx";
import type { ReadyDraft } from "./draft-controller.ts";
import { ignoreRepeatedKey } from "./ignore-repeated-key.ts";
import {
	isOver,
	type SendBlock,
	type SendRequest,
	type SendRequests,
	sendBlock,
} from "./send-request.ts";

export interface SendRequestPanelProps {
	readonly requests: SendRequests;
	readonly snapshot: ReadyDraft;
	/** The owner's time zone, null while it isn't known. */
	readonly ownerZone: string | null;
	readonly onSaveAgain: () => Promise<void>;
	/** With this the owner goes on from here: to the window that approves, or to taking a send back. */
	readonly approvals?: SendApprovals | undefined;
}

type Lateness = Extract<Schedule, { readonly kind: "at" }>["latenessSec"];

const LATENESS: readonly (readonly [Lateness, string])[] = [
	[900, "15 minutes"],
	[3600, "1 hour"],
	[14400, "4 hours"],
	[86400, "1 day"],
];

export const REFUSALS: Readonly<Record<SendRefusal, string>> = {
	DRAFT_LOCKED:
		"This reply already has a send that waits with another time, is approved or is on its way. To withdraw one that still waits, change the reply and save it.",
	FLAGS_CHANGED:
		"There's a new warning about this reply that you haven't seen. Save the reply again, look at its warnings, then ask again.",
	MAIL_MISSING:
		"The message that this reply answers isn't stored at the hub, so the reply can't be sent. Copy your text into a reply to another message.",
	MAIL_PROCESSING:
		"The hub is still reading the message that this reply answers. Ask again in a few minutes.",
	// What isn't about the reply itself can change without the page, so it's told as past.
	ACCOUNT_READ_ONLY:
		"When you asked, this account was only allowed to read. You can ask again once sending is allowed for it.",
	ACCOUNT_INACTIVE:
		"When you asked, this account was paused, disconnected or signed out. You can ask again once it runs.",
	RECIPIENT_MISSING:
		"This reply has no recipient. It needs one before it can be sent, and this page can't add one yet.",
	BCC_UNSUPPORTED:
		"This reply has a Bcc recipient, and Bcc can't be sent yet. The recipient has to be removed first, and this page can't do that yet.",
	ATTACHMENTS_UNAVAILABLE:
		"An attached file isn't stored at the hub, so this reply can't be sent. The file has to be attached again, and this page can't do that yet.",
	CONTENT_UNSUPPORTED:
		"The text, the subject or an address can't be sent as it is, for example because it's empty or too long. Change it and save the reply, then ask again.",
	SCHEDULE_TIME_INVALID:
		"That time can't be used. Choose a full minute between one minute and 30 days from now.",
	LOCAL_TIME_MISMATCH:
		"That local time doesn't exist or doesn't fit your time zone. Choose the time again.",
	SCHEDULE_LIMIT:
		"When you asked, this account had 100 scheduled sends and couldn't have more. Ask to send now, or ask again when one of them is done.",
	SCHEDULING_UNAVAILABLE:
		"When you asked, the hub couldn't work out times in your time zone. You can still ask to send now.",
	UNAVAILABLE: "The hub couldn't prepare this send. Try again later.",
};
const REFUSED = "The hub refused this request, so nothing was asked. Try again later.";
const LOST =
	"The hub didn't answer, so it isn't clear whether it took your request. Trying again repeats the same request. If its send already waits for your approval, that adds no second one.";

const BLOCKS: Readonly<Partial<Record<SendBlock, string>>> = {
	locked: "An approved send holds this reply, so you can't ask for another one now.",
	saving: "Wait until your text is saved. Only the saved reply can be sent.",
	discarding: "Wait until it's clear whether the reply was discarded.",
	undecided: "Decide first which text to keep. Only the saved reply can be sent.",
	unsaved: "Save your text first. Only the saved reply can be sent.",
};

const ENDED: Readonly<Record<Exclude<ReadyDraft["draft"]["state"], "open">, string>> = {
	sent: "This reply was sent.",
	discarded: "This reply was discarded, so it can't be sent.",
};

const NOT_SENT: Readonly<Partial<Record<OutboxState, string>>> = {
	FAILED: "sending it failed",
	CANCELLED: "the send was cancelled",
	REJECTED: "the request was rejected",
	SUPERSEDED: "the reply was changed later",
	EXPIRED: "it wasn't approved in time",
};
const APPROVAL_LOST: Readonly<Record<Exclude<StateReason, "restored" | "not_found">, string>> = {
	missed: "its time passed before the hub could send it",
	new_reply: "a new message arrived first",
	channel_changed: "the conversation changed",
	approver_revoked: "the device that approved it isn't trusted any more",
	credential_lost: "the account is signed out",
	plugin_quarantined: "the account's plugin was stopped",
	policy: "the rules for sending changed",
};
const LOOK_FIRST =
	"Look among your sent messages before you ask again, so that it doesn't go out twice.";
const EARLIER = "An earlier send of this reply may have gone out.";

function mayBeOut({ state, stateReason }: OutboxItem): boolean {
	return state === "SENT" || stateReason === "not_found" || stateReason === "restored";
}

/** How a send ended that waited, was approved, or came from a request without an answer. */
function overText(
	{ rev, state, stateReason }: OutboxItem,
	newest: number,
	earlier: boolean,
): string {
	if (state === "SENT") return `Revision ${rev} was sent.`;
	// Without a newer revision nobody changed the reply, and the other request can have been sent.
	if (state === "SUPERSEDED" && rev === newest)
		return `Another request took the place of the one for revision ${rev}.`;
	let reason = NOT_SENT[state] ?? "its send ended";
	let next = "";
	if (state === "NEEDS_REAPPROVAL") {
		if (stateReason === "not_found")
			return `The hub couldn't confirm whether revision ${rev} was sent, so it may have gone out. ${LOOK_FIRST}`;
		if (stateReason === "restored")
			return `The hub was restored from a backup, so revision ${rev} needs a new approval. The hub that you used before may have sent it or may still send it. ${LOOK_FIRST}`;
		reason = APPROVAL_LOST[stateReason];
		next = " To send it, ask again and approve it again.";
	}
	return earlier
		? `Revision ${rev} wasn't sent this time, because ${reason}. ${EARLIER} ${LOOK_FIRST}`
		: `Revision ${rev} wasn't sent, because ${reason}.${next}`;
}

function localTime({ localWallTime, zone }: Omit<ScheduleTimeSelection, "notBefore">): string {
	return `${localWallTime.slice(0, 10)} ${localWallTime.slice(11, 16)} (${zone}, UTC${localWallTime.slice(16)})`;
}

/** The schedule is only known for a request that was made on this page. */
function waitingText(
	rev: number,
	schedule: Schedule | undefined,
	earlier: boolean,
	unread: boolean,
): string {
	const before = earlier
		? `${EARLIER} Look among your sent messages before you approve this one. `
		: unread
			? ""
			: "Nothing has been sent. ";
	const time =
		schedule === undefined
			? "If you chose a time for it, the desktop app shows that time."
			: schedule.kind === "now"
				? "It goes out after your approval."
				: `It's planned for ${localTime(schedule)}.`;
	return `${before}Revision ${rev} waits for your approval in the trusted window of the desktop app. ${time} If you change the reply and save it, this request is withdrawn.`;
}

/** What became of the last request, or of the send that the page knew about. */
function statusText(
	{ draft, revision, waiting, sends, refresh }: ReadyDraft,
	last: SendRequest | undefined,
	block: SendBlock | null,
	refused: boolean,
): string {
	const earlier = sends.some(mayBeOut);
	if (draft.state === "discarded" && earlier) return `${ENDED.discarded} ${EARLIER}`;
	if (draft.state !== "open") return ENDED[draft.state];
	if (waiting !== null && block === "waiting")
		return waitingText(
			waiting.rev,
			last?.status === "waiting" && last.itemId === waiting.id ? last.request.schedule : undefined,
			earlier,
			// No reading has shown this send yet, and the last one failed.
			(refresh === "failed" || refresh === "retrying") &&
				!sends.some(({ id }) => id === waiting.id),
		);
	if (block === "asking") return "Asking the hub.";
	if (last?.status === "conflict" && last.rev === revision.rev)
		return `Revision ${revision.rev} (${AUTHORS[revision.author.kind]}) came first, so nothing was asked. Look at it before you ask again.`;
	// Another request can have come after the one that the page knew, and then that one tells more.
	const over =
		last?.status === "over" && last.rev === revision.rev && block !== "locked"
			? sends.find(isOver)
			: undefined;
	if (over !== undefined) return overText(over, revision.rev, earlier);
	return earlier && block === null && !refused ? `${EARLIER} ${LOOK_FIRST}` : "";
}

/** Turns the saved reply into a send that waits for the owner's approval elsewhere. */
export function SendRequestPanel({
	requests,
	snapshot,
	ownerZone,
	onSaveAgain,
	approvals,
}: SendRequestPanelProps): ReactElement {
	const { draft, revision, waiting } = snapshot;
	const live = snapshot.locks[0] ?? waiting;
	const read = () => requests.get(draft.id);
	const last = useSyncExternalStore(requests.subscribe, read, read);
	const id = useId();
	const panel = useRef<HTMLElement>(null);
	const keptFocus = useKeptFocus();
	const [selection, select] = useState<ScheduleTimeSelection>();
	const [latenessSec, setLateness] = useState<Lateness>(3600);
	const [holdIfNewInbound, setHold] = useState(true);
	const block = sendBlock(snapshot, last);
	const ended = block === "ended";
	const chosen = selection?.zone === ownerZone ? selection : undefined;
	const running = block === "asking" || block === "lost";
	const refusal =
		!ended &&
		last?.status === "refused" &&
		last.request.expectedRev === revision.rev &&
		(waiting === null || last.reason === "DRAFT_LOCKED")
			? last.reason
			: undefined;
	const problem =
		block === "lost" ? LOST : refusal === null ? REFUSED : refusal && REFUSALS[refusal];
	const why = block === null ? undefined : BLOCKS[block];
	const ask = (schedule: Schedule, { detail }: MouseEvent): void => {
		// The answer to the first click of a double click can bring a text that nobody has read yet.
		if (detail < 2) void requests.ask(draft.id, { expectedRev: revision.rev, schedule });
	};
	const act = (action: () => Promise<void>) => () => {
		// The pressed button leaves the screen, so the focus goes to where the answer appears.
		panel.current?.focus();
		void action();
	};
	return (
		<section
			ref={panel}
			className="send-request"
			aria-labelledby={`${id}-title`}
			tabIndex={-1}
			onKeyDown={ignoreRepeatedKey}
			{...keptFocus}
		>
			<h3 id={`${id}-title`}>Send this reply</h3>
			{!ended && waiting === null && (
				<p>
					Asking sends nothing. You approve every send in the trusted window of the desktop app.
				</p>
			)}
			<div id={`${id}-state`}>
				<p role="status">{statusText(snapshot, last, block, refusal !== undefined)}</p>
				{problem !== undefined && <p role="alert">{problem}</p>}
				{why !== undefined && <p>{why}</p>}
			</div>
			{approvals !== undefined && live !== null && !ended && (
				<SendSteps
					key={live.id}
					approvals={approvals}
					item={live}
					ownerZone={ownerZone}
					besideReply
				/>
			)}
			{block === "lost" && (
				<button type="button" onClick={act(() => requests.tryAgain(draft.id))}>
					Try again
				</button>
			)}
			{block === null && refusal === "FLAGS_CHANGED" && (
				<button type="button" onClick={act(onSaveAgain)}>
					Save the reply again
				</button>
			)}
			{!ended && (
				<button
					type="button"
					aria-disabled={block !== null || undefined}
					aria-describedby={`${id}-state`}
					onClick={(event) => ask({ kind: "now" }, event)}
				>
					Ask to send now
				</button>
			)}
			{ended ? null : ownerZone === null ? (
				<p>Your time zone isn't loaded yet, so you can't choose a time.</p>
			) : (
				<details>
					<summary>Choose a time</summary>
					{/* The field doesn't say when its time is given up, so a change in it clears the choice. */}
					<div onChange={() => select(undefined)}>
						<ScheduleTimeField ownerZone={ownerZone} onSelect={select} disabled={running} />
					</div>
					<p>
						<label htmlFor={`${id}-late`}>It may go out late by up to</label>{" "}
						<select
							id={`${id}-late`}
							value={latenessSec}
							disabled={running}
							onChange={({ currentTarget: { value } }) =>
								setLateness(LATENESS.find(([seconds]) => String(seconds) === value)?.[0] ?? 3600)
							}
						>
							{LATENESS.map(([seconds, label]) => (
								<option key={seconds} value={seconds}>
									{label}
								</option>
							))}
						</select>
					</p>
					<p>
						<label>
							<input
								type="checkbox"
								checked={holdIfNewInbound}
								disabled={running}
								onChange={(event) => setHold(event.currentTarget.checked)}
							/>{" "}
							Hold it if a new message arrives
						</label>
					</p>
					<p id={`${id}-time`}>
						{chosen === undefined ? "No time is chosen yet." : `Chosen: ${localTime(chosen)}.`}
					</p>
					<button
						type="button"
						aria-disabled={block !== null || chosen === undefined || undefined}
						aria-describedby={`${id}-time ${id}-state`}
						onClick={(event) => {
							if (chosen !== undefined)
								ask({ kind: "at", ...chosen, latenessSec, holdIfNewInbound }, event);
						}}
					>
						Ask to send at a chosen time
					</button>
				</details>
			)}
		</section>
	);
}
