import type { SchedulingStatus } from "@draftyak/protocol/hub-runtime";
import { type ReactElement, useEffect, useId, useSyncExternalStore } from "react";
import type { SchedulingNoticeController } from "./notice-controller.ts";

export interface AvailabilityLineProps {
	/** Null while the hub's mode isn't known; the stricter desktop wording then applies. */
	readonly scheduling: SchedulingStatus | null;
}

/** Shown with every scheduled time, whether or not the notice was acknowledged. */
export function AvailabilityLine({ scheduling }: AvailabilityLineProps): ReactElement {
	return (
		<div className="desktop-scheduling__availability">
			<p>
				{scheduling?.mode === "service"
					? "A scheduled message goes out only while the computer that runs your hub is on, awake and online."
					: "A scheduled message goes out only while this computer is on, awake and online, with DraftYak running."}{" "}
				A closed lid, an empty battery or sleep can stop it.
			</p>
			<p>
				If it can't go out in the time you allow, it isn't sent late. It needs your approval again.
				A hub on a computer that is always on avoids this.
			</p>
			{scheduling?.scheduler === "unavailable" && (
				<p role="status">
					Scheduled sending isn't running right now. No scheduled message goes out until it is.
				</p>
			)}
		</div>
	);
}

export interface SchedulingNoticeProps extends AvailabilityLineProps {
	readonly controller: SchedulingNoticeController;
}

/** Asked once per hub, before the first scheduled message. */
export function SchedulingNotice({ controller, scheduling }: SchedulingNoticeProps): ReactElement {
	const headingId = useId();
	const notice = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
	useEffect(() => {
		if (controller.getSnapshot().status === "loading") void controller.load();
	}, [controller]);
	if (notice.status === "unavailable")
		return (
			<div>
				<AvailabilityLine scheduling={scheduling} />
				<p role="alert">DraftYak couldn't check whether you have read this.</p>
				<button type="button" onClick={() => void controller.load()}>
					Try again
				</button>
			</div>
		);
	if (notice.status !== "unread")
		return (
			<div>
				<AvailabilityLine scheduling={scheduling} />
				{notice.status === "loading" && <p role="status">Checking whether you have read this.</p>}
			</div>
		);
	return (
		<section aria-labelledby={headingId}>
			<h3 id={headingId}>Before you schedule a message</h3>
			<AvailabilityLine scheduling={scheduling} />
			<p>You see this question once. Your answer doesn't approve any message.</p>
			{notice.failed && <p role="alert">Your answer couldn't be saved. Try again.</p>}
			<button type="button" disabled={notice.saving} onClick={() => void controller.acknowledge()}>
				I understand
			</button>
		</section>
	);
}
