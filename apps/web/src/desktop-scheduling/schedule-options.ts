import { renderLocalWallTime, resolveLocalTime } from "@draftyak/protocol/schedule";
import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import type { ScheduleTimeSelection } from "../scheduling/ScheduleTimeField.tsx";
import type { OwnerSettingsEdit } from "../settings/OwnerSettingsField.tsx";

export type LatenessSec = ScheduleAt["latenessSec"];

export const LATENESS_LABELS: ReadonlyMap<LatenessSec, string> = new Map([
	[900, "15 minutes"],
	[3600, "1 hour"],
	[14_400, "4 hours"],
	[86_400, "1 day"],
]);

export type ScheduleProblem = "too_soon" | "too_far";

export interface SchedulePreset {
	readonly label: string;
	readonly selection: ScheduleTimeSelection;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const HORIZON_MS = 30 * DAY_MS;

// Indexed by Date.getUTCDay().
const WEEKDAYS = [
	["sun", "Sunday"],
	["mon", "Monday"],
	["tue", "Tuesday"],
	["wed", "Wednesday"],
	["thu", "Thursday"],
	["fri", "Friday"],
	["sat", "Saturday"],
] as const;

/** Midnight UTC of the calendar date that a local wall time starts with. */
function calendarDay(localWallTime: string): number {
	return Date.parse(`${localWallTime.slice(0, 10)}T00:00:00Z`);
}

export function weekdayName(localWallTime: string): string {
	return WEEKDAYS[new Date(calendarDay(localWallTime)).getUTCDay()]?.[1] ?? "";
}

/** The hub decides again when the send is proposed; this only explains a refusal early. */
export function scheduleProblem(notBefore: number, now: number): ScheduleProblem | null {
	if (notBefore < now + MINUTE_MS) return "too_soon";
	return notBefore > now + HORIZON_MS ? "too_far" : null;
}

export function scheduleAt(
	time: ScheduleTimeSelection,
	latenessSec: LatenessSec,
	holdIfNewInbound: boolean,
): ScheduleAt {
	return Object.freeze({
		kind: "at",
		notBefore: time.notBefore,
		zone: time.zone,
		localWallTime: time.localWallTime,
		latenessSec,
		holdIfNewInbound,
	});
}

/** Quick choices in the owner's zone. A time that a clock change skips or repeats is left out. */
export function schedulePresets(
	now: number,
	{ zone, workingHours }: OwnerSettingsEdit,
): readonly SchedulePreset[] {
	const presets: SchedulePreset[] = [];
	const add = (label: string, instant: () => number): void => {
		try {
			const notBefore = instant();
			const localWallTime = renderLocalWallTime(notBefore, zone);
			if (scheduleProblem(notBefore, now) !== null) return;
			const selection = Object.freeze({ notBefore, zone, localWallTime });
			presets.push(Object.freeze({ label, selection }));
		} catch {
			// No quick choice is offered for a time that local rules can't place once.
		}
	};
	add("In one hour", () => Math.ceil((now + HOUR_MS) / MINUTE_MS) * MINUTE_MS);
	let today: number;
	try {
		today = calendarDay(renderLocalWallTime(now, zone));
	} catch {
		return Object.freeze(presets);
	}
	const startOn = (day: number) => (): number =>
		resolveLocalTime(`${new Date(day).toISOString().slice(0, 10)}T${workingHours.start}`, zone);
	add(`Tomorrow at ${workingHours.start}`, startOn(today + DAY_MS));
	for (let days = 1; days <= 7; days += 1) {
		const day = today + days * DAY_MS;
		const weekday = WEEKDAYS[new Date(day).getUTCDay()];
		if (weekday === undefined || !workingHours.days.includes(weekday[0])) continue;
		if (days > 1) add(`${weekday[1]} at ${workingHours.start}`, startOn(day));
		break;
	}
	return Object.freeze(presets);
}
