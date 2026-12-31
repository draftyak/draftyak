import type { OutboxItem } from "@draftyak/protocol/entities/outbox";
import {
	type ReactElement,
	type ReactNode,
	useEffect,
	useId,
	useState,
	useSyncExternalStore,
} from "react";
import { ignoreRepeatedKey } from "../composer/ignore-repeated-key.ts";
import { ScheduledTimestamp } from "../scheduling/ScheduledView.tsx";
import { displayTime } from "../scheduling/scheduled-view-model.ts";
import type { SendApprovals, SendApprovalsSnapshot, TakeBackStatus } from "./send-approvals.ts";
import "./send-steps.css";

export interface SendStepsProps {
	readonly approvals: SendApprovals;
	/** The send as the hub last showed it. */
	readonly item: OutboxItem;
	/** The owner's time zone, null while it isn't known. */
	readonly ownerZone: string | null;
	/** The id of what names this send, on a page with several of them. */
	readonly describedBy?: string;
	/** Set beside the reply itself, where the page already says how to withdraw a send that waits. */
	readonly besideReply?: boolean;
}

type Opening = NonNullable<SendApprovalsSnapshot["opening"]>;

const OPENING: Readonly<Record<Opening["status"], string>> = {
	opening: "Opening the trusted window.",
	opened:
		"The trusted window opened. You approve this send there. Without your approval it doesn't go out.",
	explained: "The trusted window opened. It says why you can't approve this send there.",
	BUSY: "The trusted window is busy with something else. Finish that there, then try again.",
	UNCONFIRMED:
		"Your hub hasn't confirmed this computer, so you can't approve a send here. Confirm this computer first.",
	FORBIDDEN:
		"Your hub doesn't let this computer approve a send. Approve it on a computer that may.",
	STALE: "This send doesn't wait for your approval any more, so the trusted window didn't open.",
	INVALID: "The hub's answer failed its checks, so the trusted window didn't open. Try again.",
	UNAVAILABLE: "The trusted window couldn't be opened.",
};
const OPENED_WELL: readonly Opening["status"][] = ["opening", "opened", "explained"];
/** The window has no button for this. */
const WITHDRAWAL = "To withdraw it, change its draft in the inbox and save it.";

const TAKING_BACK: Readonly<Record<TakeBackStatus, string>> = {
	asking: "Taking this send back.",
	done: "This send was taken back, so it doesn't go out.",
	over: "This send had already ended without going out, so there was nothing to take back.",
	on_its_way: "This send was already on its way, so it couldn't be taken back.",
	sent: "This was already sent, so it couldn't be taken back.",
	may_be_out:
		"This couldn't be taken back, and it may have gone out. Look among your sent messages before you send it again.",
	missing: "The hub didn't find this send, so it couldn't be taken back. It may still go out.",
	forbidden: "Your hub doesn't let this computer take a send back, so this one still goes out.",
	unconfirmed:
		"The hub didn't answer, so it isn't clear whether this send was taken back. It may still go out.",
};
const TAKEN_WELL: readonly TakeBackStatus[] = ["asking", "done", "over"];
/** After these another try can still change something. */
const TRY_AGAIN: readonly TakeBackStatus[] = ["forbidden", "unconfirmed"];

/** The hub says when a send may go out. This page's own clock only counts down to that. */
function useSecondsLeft(approvals: SendApprovals, item: OutboxItem): number {
	const [left, setLeft] = useState(() => approvals.timeLeft(item));
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const look = (): void => {
			const next = approvals.timeLeft(item);
			setLeft(next);
			if (next > 0) timer = setTimeout(look, next % 1000 || 1000);
		};
		look();
		return () => clearTimeout(timer);
	}, [approvals, item]);
	return Math.ceil(left / 1000);
}

function TimeLeft({ approvals, item }: Pick<SendStepsProps, "approvals" | "item">): ReactElement {
	const seconds = useSecondsLeft(approvals, item);
	return (
		<p>
			{seconds === 0 ? (
				"It can go out at any moment, but you can still try to take it back."
			) : (
				<>
					You can take it back for{" "}
					<span role="timer">
						{seconds} more {seconds === 1 ? "second" : "seconds"}
					</span>
					.
				</>
			)}
		</p>
	);
}

/** What a send that isn't over needs from the owner, or what became of the owner's approval. */
function stateText(
	{ state, notBefore }: OutboxItem,
	ownerZone: string | null,
	refused: boolean,
): ReactNode {
	switch (state) {
		case "APPROVED":
			return `This send is approved.${refused ? "" : " You can take it back for a moment."}`;
		case "SCHEDULED":
			return (
				<>
					This send is approved and goes out at{" "}
					<ScheduledTimestamp value={displayTime(notBefore, ownerZone ?? "UTC").value} />.
					{!refused && " Until then you can take it back."}
				</>
			);
		case "SENDING":
		case "RETRY_WAIT":
			return "This send is on its way, so it can't be taken back any more.";
		case "UNKNOWN":
			return "The hub doesn't know yet whether this was sent, so it can't be taken back any more.";
		default:
			return "";
	}
}

/**
 * The owner's next step for one send: opening the trusted window that approves it, and after that
 * taking it back for as long as the hub allows. This page itself approves nothing.
 */
export function SendSteps({
	approvals,
	item,
	ownerZone,
	describedBy,
	besideReply,
}: SendStepsProps): ReactElement {
	const { opening, takingBack } = useSyncExternalStore(approvals.subscribe, approvals.getSnapshot);
	const stateId = useId();
	const { state } = item;
	const waits = state === "PENDING_APPROVAL";
	const revocable = state === "APPROVED" || state === "SCHEDULED";
	const opened = waits && opening?.outboxId === item.id ? opening : undefined;
	const windowOpened = opened?.status === "opened" || opened?.status === "explained";
	const taken = revocable && takingBack?.outboxId === item.id ? takingBack.status : undefined;
	const settled = taken !== undefined && !TRY_AGAIN.includes(taken);
	const refused = taken === "forbidden" || taken === "missing";
	const description = describedBy === undefined ? stateId : `${describedBy} ${stateId}`;

	let news = stateText(item, ownerZone, refused);
	let problem: ReactNode;
	if (opened !== undefined && OPENED_WELL.includes(opened.status)) news = OPENING[opened.status];
	else if (opened !== undefined)
		problem = (
			<>
				{OPENING[opened.status]}
				{opened.status === "UNAVAILABLE" && ` ${opened.help ?? "Try again."}`}
				{opened.code !== null && (
					<>
						{" "}
						Code: <code>{opened.code}</code>
					</>
				)}
			</>
		);
	else if (taken !== undefined && TAKEN_WELL.includes(taken)) news = TAKING_BACK[taken];
	else if (taken !== undefined) problem = TAKING_BACK[taken];

	return (
		<div className="send-steps">
			<div id={stateId}>
				<p role="status">
					{news}
					{windowOpened && !besideReply && ` ${WITHDRAWAL}`}
				</p>
				{problem !== undefined && <p role="alert">{problem}</p>}
				{state === "APPROVED" && !settled && !refused && (
					<TimeLeft approvals={approvals} item={item} />
				)}
			</div>
			{waits && !approvals.canOpen() && (
				<p>
					This page can't open that window. Approve this send in the DraftYak app, on a computer
					that your hub has confirmed.
				</p>
			)}
			{waits && approvals.canOpen() && (
				<button
					type="button"
					aria-disabled={opening?.status === "opening" || undefined}
					aria-describedby={description}
					onKeyDown={ignoreRepeatedKey}
					onClick={({ detail }) => {
						// The second click of a double click would load the open window once more.
						if (detail < 2) void approvals.open(item.id);
					}}
				>
					{windowOpened ? "Show the trusted window again" : "Open the trusted window"}
				</button>
			)}
			{revocable && (
				<button
					type="button"
					aria-disabled={settled || takingBack?.status === "asking" || undefined}
					aria-describedby={description}
					onKeyDown={ignoreRepeatedKey}
					onClick={() => {
						if (!settled) void approvals.takeBack(item.id);
					}}
				>
					Take back
				</button>
			)}
		</div>
	);
}
