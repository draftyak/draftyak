import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { type ReactElement, type ReactNode, useId } from "react";
import { knownCallFailure } from "./call-failures.ts";
import type { DesktopReview } from "./desktop-bridge.ts";
import type { DesktopReviewState, DesktopSnapshot } from "./desktop-controller.ts";
import { mayReview, reviewOf, sameReview } from "./desktop-view.ts";

export function Fact({
	term,
	children,
}: {
	readonly term: string;
	readonly children: ReactNode;
}): ReactElement {
	return (
		<div>
			<dt>{term}</dt>
			<dd>{children}</dd>
		</div>
	);
}

export function Codes({ values }: { readonly values: readonly string[] }): ReactElement {
	return (
		<ul>
			{values.map((value) => (
				<li key={value}>
					<code>{value}</code>
				</li>
			))}
		</ul>
	);
}

const CAPABILITIES: Readonly<Record<DeviceCapability, string>> = {
	read: "Read conversations",
	draft: "Write drafts",
	organize: "Organize conversations",
	approve: "Approve sends",
	admin: "Change hub settings",
};

export function Capabilities({
	held,
}: {
	readonly held: readonly DeviceCapability[];
}): ReactElement {
	if (held.length === 0) return <>Nothing</>;
	return (
		<ul>
			{held.map((capability) => (
				<li key={capability}>{CAPABILITIES[capability]}</li>
			))}
		</ul>
	);
}

const REVIEW_STATES: Readonly<Record<DesktopReviewState["status"], string>> = {
	checking: "Checking with the hub.",
	opened: "The review opened in its own window. Nothing changes until you approve it there.",
	BUSY: "The review window is still busy with something else. Finish that there, then try again.",
	UNCONFIRMED:
		"The hub has not confirmed this device, so it opens no review here. Confirm this device first.",
	STALE: "This changed after it was shown, so its review was not opened. Check it again.",
	FORBIDDEN: "The hub does not let this device open the review.",
	INVALID: "The hub's answer failed its checks, so no review was opened. Try again.",
	UNAVAILABLE: "The review window could not be opened.",
};

/** Why the app itself opened no window, where trying again wouldn't help. */
const REVIEW_REASONS: ReadonlyMap<string | null, string> = new Map([
	[
		"OPERATION_NOT_SHOWN",
		"This app can't show all of this request. Update DraftYak on this computer, then try again.",
	],
	[
		"PAIR_DIGITS_DIFFERED",
		"You said that this device shows other digits. Pair it again with a new code.",
	],
]);

function reviewText({ status, code }: DesktopReviewState): string {
	const text = REVIEW_STATES[status];
	if (status !== "UNAVAILABLE") return text;
	return `${text} ${REVIEW_REASONS.get(code) ?? knownCallFailure(code) ?? "Try again."}`;
}

const REVIEW_NEEDS: Readonly<Record<DesktopReview["kind"], string>> = {
	"pair-confirm": "Confirm it on a device that holds every right.",
	"device-revocation":
		"To remove a device, use one that may approve sends and change hub settings.",
	"plugin.install": "Review it on a device that may change hub settings.",
	"plugin.upgrade": "Review it on a device that may change hub settings.",
	send: "Review it on a device that may approve mail.",
};

/** One row's way to the trusted window, which alone shows the statement and asks for the PIN. */
export function ReviewAction({
	snapshot,
	rowId,
	children,
}: {
	readonly snapshot: DesktopSnapshot;
	readonly rowId: string;
	readonly children: ReactNode;
}): ReactElement | null {
	const statusId = useId();
	const { access, review, status, view } = snapshot;
	const offered = reviewOf(view, rowId);
	const allowed = offered !== null && mayReview(access, offered);
	const result = review?.rowId === rowId ? review : null;
	// An open window says nothing about the row once that row offers something else.
	const said =
		result === null || (result.status === "opened" && !sameReview(result.request, offered))
			? null
			: result;
	if (offered === null && said === null) return null;
	return (
		<div className="desktop-screens__review">
			{allowed && (
				<button
					type="button"
					aria-disabled={status !== "ready" || review?.status === "checking"}
					aria-describedby={statusId}
					onClick={() => snapshot.openReview(rowId)}
				>
					{children}
				</button>
			)}
			{offered !== null && !allowed && <p>{REVIEW_NEEDS[offered.kind]}</p>}
			<p id={statusId} role="status">
				{said !== null && reviewText(said)}
				{said !== null && said.code !== null && (
					<>
						{" "}
						Code: <code>{said.code}</code>
					</>
				)}
			</p>
		</div>
	);
}
