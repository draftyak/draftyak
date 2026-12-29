import type { SendReview } from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import type { OutboxItem, OutboxState } from "@draftyak/protocol/entities/outbox";
import {
	type ReactElement,
	useEffect,
	useId,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { ScheduledTimestamp, type ScheduledViewProps } from "../scheduling/ScheduledView.tsx";
import { displayTime, STATE_LABELS } from "../scheduling/scheduled-view-model.ts";
import type { MissingReview } from "./ApprovalQueue.tsx";
import { type ProposalGroup, proposalGroup } from "./proposals.ts";
import {
	type ReviewQueueState,
	ReviewWorkspace,
	type ReviewWorkspaceProps,
} from "./ReviewWorkspace.tsx";
import {
	MAX_PROPOSALS,
	type OlderProposals,
	type ReviewController,
	type ReviewSnapshot,
	SWITCHING,
} from "./review-controller.ts";
import { SendSteps } from "./SendSteps.tsx";
import { createScreenTracker } from "./screen-tracker.ts";
import type { SendApprovals } from "./send-approvals.ts";
import { useKeptFocus } from "./use-kept-focus.ts";

export interface ReviewViewProps {
	/** The selected account, or null while none is chosen. */
	readonly account: Account | null;
	readonly controller: ReviewController;
	/** The zone of the owner's settings. Every time on this page is shown in it. */
	readonly ownerZone: string;
	/** Another scheduled part, such as the desktop app's own. */
	readonly renderScheduled?: ReviewWorkspaceProps["renderScheduled"];
	readonly onInspectScheduled?: ScheduledViewProps["onInspect"];
	/** Opens the window that approves a proposal, where there is one, and takes a send back. */
	readonly approvals?: SendApprovals | undefined;
}

const LABELS: Readonly<Record<OutboxState, string>> = {
	...STATE_LABELS,
	SUPERSEDED: "Replaced by a newer version",
	UNKNOWN: "Not known yet whether it was sent",
};

function ProposalList({
	heading,
	items,
	ownerZone,
	approvals,
}: {
	readonly heading: string;
	readonly items: readonly OutboxItem[];
	readonly ownerZone: string;
	readonly approvals?: SendApprovals | undefined;
}): ReactElement {
	const id = useId();
	return (
		<section aria-labelledby={id}>
			<h2 id={id}>{heading}</h2>
			{items.length === 0 ? (
				<p>None</p>
			) : (
				<ul className="review-view-list" aria-labelledby={id}>
					{items.map((item) => (
						<li key={item.id}>
							<p>
								<strong>{LABELS[item.state]}</strong>
							</p>
							<dl>
								<dt>Proposal</dt>
								<dd id={`${id}-${item.id}`}>
									<code>{item.id}</code>
								</dd>
								<dt>Proposed by {item.proposedBy.kind === "owner" ? "you" : "an agent"}</dt>
								<dd>
									<ScheduledTimestamp value={displayTime(item.createdAt, ownerZone).value} />
								</dd>
								<dt>Last change</dt>
								<dd>
									<ScheduledTimestamp value={displayTime(item.updatedAt, ownerZone).value} />
								</dd>
							</dl>
							{approvals !== undefined && (
								<SendSteps
									approvals={approvals}
									item={item}
									ownerZone={ownerZone}
									describedBy={`${id}-${item.id}`}
								/>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** The rows come newest first whatever their state, so an unread page can hold a waiting one. */
function OlderPart({
	older,
	onLoad,
}: {
	readonly older: OlderProposals;
	readonly onLoad: () => void;
}): ReactElement | null {
	if (older === "none") return null;
	return (
		<div className="review-view-notice">
			<p>
				{older === "limit"
					? `Only the newest ${MAX_PROPOSALS.toLocaleString("en-US")} proposals can be shown here.`
					: "Only the newest proposals are loaded."}{" "}
				Older ones can still be waiting or scheduled.
			</p>
			{older === "failed" && <p role="alert">Older proposals couldn't be loaded.</p>}
			{older !== "limit" && (
				<button type="button" aria-disabled={older === "loading"} onClick={onLoad}>
					{older === "loading" ? "Loading older proposals" : "Show older proposals"}
				</button>
			)}
		</div>
	);
}

/** Says when the rows are being read again, and when they are old because that failed. */
function Freshness({
	snapshot,
	onRetry,
}: {
	readonly snapshot: ReviewSnapshot;
	readonly onRetry: () => void;
}): ReactElement {
	const { status, scheduling, proposalsRead, schedulingRead } = snapshot;
	const oldRows = status === "ready" && proposalsRead.failed;
	const running = proposalsRead.running || schedulingRead.running;
	const [asked, setAsked] = useState(false);
	if (asked && !running) setAsked(false);
	// A new element is announced. The hub's events leave a failure in place, so that it is heard
	// once, and again only after a try that the owner asked for.
	const attempt = asked ? "asked" : "ended";
	const role = asked ? undefined : "alert";
	return (
		<div className="review-view-notice">
			<p>{status === "ready" && running ? "Checking for changes." : null}</p>
			{oldRows && (
				<p key={`proposals-${attempt}`} role={role}>
					These proposals couldn't be updated and may be out of date.
				</p>
			)}
			{schedulingRead.failed && (
				<p key={`scheduling-${attempt}`} role={role}>
					{scheduling === null
						? "The scheduling status couldn't be loaded."
						: "The scheduling status couldn't be updated and may be out of date."}
				</p>
			)}
			{status === "ready" && schedulingRead.failed && scheduling === null && (
				<p>If this stays, update your hub. An older one doesn't report it.</p>
			)}
			{(oldRows || schedulingRead.failed) && (
				<button
					type="button"
					aria-disabled={running}
					onClick={() => {
						if (running) return;
						setAsked(true);
						onRetry();
					}}
				>
					Try again
				</button>
			)}
		</div>
	);
}

function inGroup(items: readonly OutboxItem[], group: ProposalGroup): readonly OutboxItem[] {
	return items.filter((item) => proposalGroup(item) === group);
}

function queueState(
	snapshot: ReviewSnapshot,
	accountId: string,
	controller: ReviewController,
	shown: Pick<
		Extract<ReviewQueueState, { status: "ready" }>,
		"newestOnly" | "ownerZone" | "watch" | "approvals"
	>,
): ReviewQueueState {
	if (snapshot.status === "error") return { accountId, status: "error", onRetry: controller.retry };
	if (snapshot.status !== "ready") return { accountId, status: "loading" };
	const items = inGroup(snapshot.items, "waiting");
	const reviews: SendReview[] = [];
	const missing: Record<string, MissingReview> = {};
	for (const { id } of items) {
		const details = snapshot.details[id];
		if (details?.status === "ready") reviews.push(details.review);
		else missing[id] = details?.status ?? "loading";
	}
	return {
		accountId,
		status: "ready",
		items,
		reviews,
		missing,
		onRetryReview: controller.retryReview,
		...shown,
	};
}

/** The proposals of one account from the hub. Approving stays in the desktop app's own window. */
export function ReviewView({
	account,
	controller,
	ownerZone,
	renderScheduled,
	onInspectScheduled,
	approvals,
}: ReviewViewProps): ReactElement {
	const latest = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	const accountId = account?.id ?? null;
	const tracker = useMemo(() => createScreenTracker(controller.show), [controller]);
	const keptFocus = useKeptFocus();
	useEffect(() => controller.select(accountId), [controller, accountId]);

	if (latest.status === "closed") return <p role="status">The review view is closed.</p>;
	// Until the controller has switched, its rows belong to the former account.
	const snapshot = latest.accountId === accountId ? latest : SWITCHING;
	const { items, older, scheduling, proposalsRead, schedulingRead } = snapshot;
	const loading = snapshot.status === "loading" || (scheduling === null && !schedulingRead.failed);
	const underWay = inGroup(items, "underWay");
	const newestOnly = older !== "none";
	return (
		<div className="review-view" {...keptFocus}>
			<ReviewWorkspace
				account={account}
				queue={queueState(snapshot, accountId ?? "", controller, {
					newestOnly,
					ownerZone,
					watch: tracker.watch,
					approvals,
				})}
				scheduled={{
					accountId: accountId ?? "",
					items: inGroup(items, "scheduled"),
					newestOnly,
					ownerZone,
					scheduling,
					status: snapshot.status === "error" ? "unavailable" : loading ? "loading" : "ready",
					stale: proposalsRead.failed,
					...(onInspectScheduled === undefined ? {} : { onInspect: onInspectScheduled }),
				}}
				{...(renderScheduled === undefined ? {} : { renderScheduled })}
				notice={
					<>
						<Freshness snapshot={snapshot} onRetry={controller.retry} />
						<OlderPart older={older} onLoad={controller.loadOlder} />
					</>
				}
			>
				{snapshot.status === "ready" && (
					<>
						{underWay.length > 0 && (
							<div className="review-workspace-panel">
								<ProposalList
									heading="On their way"
									items={underWay}
									ownerZone={ownerZone}
									approvals={approvals}
								/>
							</div>
						)}
						<div className="review-workspace-panel">
							<ProposalList
								heading="Ended proposals"
								items={inGroup(items, "ended")}
								ownerZone={ownerZone}
							/>
						</div>
					</>
				)}
			</ReviewWorkspace>
		</div>
	);
}
