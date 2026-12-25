import { type ReactElement, useId } from "react";
import { Fact, ignoreSecondPress, ReviewAction } from "../desktop/DesktopParts.tsx";
import type { DesktopSnapshot } from "../desktop/desktop-controller.ts";
import { displayTime } from "../inbox/presentation.ts";
import { type GmailFlowStatus, isEnding, isRunning } from "./gmail-records.ts";
import {
	CLEANUPS,
	END_AT_GOOGLE,
	END_REPLACED_AT_GOOGLE,
	GOOGLE_APPS,
	type GoogleAppState,
	MODES,
	PHASES,
	REASONS,
	REFUSALS,
	REPLACED_CLEANUPS,
	STALLED,
} from "./gmail-texts.ts";
import { type GmailSignInState, holdsUp } from "./sign-in-state.ts";

export interface SignInProgressProps {
	readonly snapshot: DesktopSnapshot;
	readonly flow: GmailFlowStatus;
	/** Connected earlier: it says nothing about the mailbox now. */
	readonly past: boolean;
	/** What the owner said about the Google app here; null when this window did not ask. */
	readonly googleApp: GoogleAppState | null;
	readonly onRetry: () => void;
	readonly onClose: () => void;
}

function Time({ at }: { readonly at: number }): ReactElement {
	const { dateTime, text } = displayTime(at);
	return <time dateTime={dateTime ?? undefined}>{text}</time>;
}

function timeLeft(remainingMs: number): string {
	const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
	return minutes === 1 ? "In about a minute" : `In about ${minutes} minutes`;
}

function title({ phase, reconnect }: GmailFlowStatus): string {
	if (phase === "connected") return "The mailbox is connected";
	if (phase === "failed") return "The sign-in did not finish";
	return reconnect ? "Signing in again" : "Adding a mailbox";
}

/** Where the sign-in stands. Only one that ran in sight of this window can be called ended elsewhere. */
function standing(
	{ id, phase, reason, reconnect }: GmailFlowStatus,
	{ cancelled, seen, sending }: GmailSignInState,
): string {
	if (phase === "review" && reconnect)
		return "Google agreed. The mailbox stays as it is until you approve the sign-in with your PIN.";
	if (reason === null) return PHASES[phase];
	if (reason === "account-changed" && !reconnect)
		return "Another account took this name during the sign-in. Try again with a different name.";
	return reason === "cancelled" && id === seen && id !== cancelled && sending !== "cancel"
		? "It was cancelled, but not on this page: another window or the desktop app ended it."
		: REASONS[reason];
}

function Permission({
	flow,
	stalled,
}: {
	readonly flow: GmailFlowStatus;
	readonly stalled: boolean;
}): ReactElement | null {
	const failed = flow.phase === "failed";
	const text = stalled ? STALLED : (failed ? CLEANUPS : REPLACED_CLEANUPS)[flow.cleanup];
	if (text === "") return null;
	return (
		<>
			<p>{text}</p>
			{(stalled || flow.cleanup === "unconfirmed") && (
				<p>{failed ? END_AT_GOOGLE : END_REPLACED_AT_GOOGLE}</p>
			)}
		</>
	);
}

/** One sign-in as the hub reports it, from its start until the owner closes its outcome. */
export function SignInProgress({
	snapshot,
	flow,
	past,
	googleApp,
	onRetry,
	onClose,
}: SignInProgressProps): ReactElement {
	const headingId = useId();
	const { signIn, status } = snapshot;
	const running = isRunning(flow);
	const held = holdsUp(flow, signIn);
	const stalled = flow.id === signIn.stalled;
	const waiting = status !== "ready" || signIn.sending !== null;
	const elsewhere = flow.id !== signIn.started;
	const inWindow = ["awaiting-client", "ready", "awaiting-google"].includes(flow.phase);
	const { refusal } = signIn;
	return (
		<section aria-labelledby={headingId} className="gmail-connection__panel">
			<h3 id={headingId} tabIndex={-1} data-step-heading="">
				{past ? "An earlier sign-in" : title(flow)}
			</h3>
			<p role="status">{past ? "It connected the mailbox." : standing(flow, signIn)}</p>
			{running && (elsewhere || inWindow) && signIn.sending !== "start" && (
				<p>
					{elsewhere &&
						"This sign-in was started in another window, or before this page was opened. "}
					{inWindow && "If no window goes on with the sign-in, cancel it and start again."}
				</p>
			)}
			{!running && (stalled || !isEnding(flow)) && <Permission flow={flow} stalled={stalled} />}
			<dl>
				<Fact term="Name">
					<bdi>{flow.alias}</bdi>
				</Fact>
				<Fact term="Mailbox">
					{flow.address !== null ? (
						<bdi>{flow.address}</bdi>
					) : running ? (
						"Not known yet"
					) : (
						"Not known"
					)}
				</Fact>
				<Fact term="Access">{MODES[flow.mode]}</Fact>
				{!flow.reconnect && <Fact term="Days of history">{flow.historyLimitDays}</Fact>}
				<Fact term="Google app">
					{googleApp === null ? "Not known here" : GOOGLE_APPS[googleApp]}
				</Fact>
				<Fact term="Started">
					<Time at={flow.createdAt} />
				</Fact>
				{running && <Fact term="Ends by itself">{timeLeft(flow.remainingMs)}</Fact>}
			</dl>
			{flow.phase === "connected" && !past && googleApp === "testing" && (
				<p>
					Your Google app is in testing, so Google ends this sign-in after seven days. Then sign in
					again here.
				</p>
			)}
			{running && refusal !== null && <p role="alert">{REFUSALS[refusal.action][refusal.code]}</p>}
			{running && (
				<ReviewAction snapshot={snapshot} rowId={flow.id}>
					Review and approve the connection
				</ReviewAction>
			)}
			<div className="gmail-connection__actions">
				{running && (
					<button
						type="button"
						aria-disabled={waiting}
						onMouseDown={ignoreSecondPress}
						onClick={({ detail }) => {
							if (detail < 2) snapshot.cancelSignIn();
						}}
					>
						Cancel the sign-in
					</button>
				)}
				{flow.phase === "failed" && !held && (
					<button type="button" onClick={onRetry}>
						Try the sign-in again
					</button>
				)}
				{!held && (
					<button type="button" onClick={onClose}>
						Close
					</button>
				)}
			</div>
		</section>
	);
}
