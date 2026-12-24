import { type ReactElement, useEffect, useState } from "react";
import { sendTime } from "./send-times.ts";

/** Keeps relative times fresh. It only changes what is displayed; the hub alone sends. */
export function useDisplayClock(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return now;
}

export interface SendTimeTextProps {
	readonly instant: number;
	readonly ownerZone: string;
	readonly now: number;
}

export function SendTimeText({ instant, ownerZone, now }: SendTimeTextProps): ReactElement {
	const time = sendTime(instant, ownerZone, now);
	return (
		<>
			<time dateTime={time.dateTime}>{time.owner}</time>, {time.relative}
			{time.device !== null && (
				<span className="desktop-scheduling__device-time">On this device: {time.device}</span>
			)}
		</>
	);
}
