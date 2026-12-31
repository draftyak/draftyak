import type { DeviceCapability } from "@draftyak/protocol/entities/device";
import { type MouseEvent, type ReactElement, type ReactNode, useId } from "react";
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

/** WebKit keeps the view in place when a step opens above it, so the focus alone may leave the step out of sight. */
export function focusInView(target: HTMLElement | null): void {
	target?.focus();
	target?.scrollIntoView({ block: "nearest" });
}

/** For a button that takes another's place: a double click's second press was meant for that one. */
export function ignoreSecondPress(event: MouseEvent): void {
	if (event.detail > 1) event.preventDefault();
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
	STALE: "This changed after it was shown, so its review was not opened. Check it again.",
	FORBIDDEN: "The hub does not let this device open the review.",
	NOT_PROVIDED: "This hub cannot do this yet, so there is no review to open.",
	UNAVAILABLE: "The review window could not be opened. Try again.",
};
const REVIEW_NEEDS: Readonly<Record<DesktopReview["kind"], string>> = {
	"pair-confirm": "Confirm it on a device that holds every right.",
	"plugin.install": "Review it on a device that may change hub settings.",
	"plugin.upgrade": "Review it on a device that may change hub settings.",
	"account.connect": "Approve it on a device that may change hub settings.",
	"account.disconnect": "Disconnect it on a device that may change hub settings.",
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
	const text =
		result === null || (result.status === "opened" && !sameReview(result.request, offered))
			? ""
			: REVIEW_STATES[result.status];
	if (offered === null && text === "") return null;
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
				{text}
			</p>
		</div>
	);
}
