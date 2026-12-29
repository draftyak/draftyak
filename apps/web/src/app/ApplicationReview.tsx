import type { ReactElement } from "react";
import { ReviewView } from "../approvals/ReviewView.tsx";
import type { ApplicationViewProps } from "./Application.tsx";
import { useOwnerZone } from "./owner-zone.ts";

/** The proposals of the chosen account, with every time in the zone that the owner has saved. */
export function ApplicationReview({
	controller,
	account,
	mail: { review, approvals },
}: ApplicationViewProps): ReactElement {
	const zone = useOwnerZone(controller);
	return (
		<>
			{account !== null && zone === null && (
				<p>Your time zone isn't known here, so times are shown in UTC. Check your settings.</p>
			)}
			<ReviewView
				account={account?.account ?? null}
				controller={review}
				ownerZone={zone ?? "UTC"}
				approvals={approvals}
			/>
		</>
	);
}
