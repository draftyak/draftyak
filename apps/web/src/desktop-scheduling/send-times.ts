import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import { weekdayName } from "./schedule-options.ts";

export interface SendTime {
	readonly dateTime: string;
	/** In the owner's zone, or in UTC when local rules are unavailable here. */
	readonly owner: string;
	/** The same instant on this device's clock, when its zone differs from the owner's. */
	readonly device: string | null;
	readonly relative: string;
}

const UNITS = [
	["day", 86_400_000],
	["hour", 3_600_000],
	["minute", 60_000],
] as const;

function deviceZone(): string | null {
	try {
		return new Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return null;
	}
}

function localText(localWallTime: string, zone: string): string {
	const wall = localWallTime.slice(0, -6).replace("T", " ");
	return `${weekdayName(localWallTime)} ${wall} (UTC${localWallTime.slice(-6)}, ${zone})`;
}

/** Rounded towards now, so a time is never described as further away than it is. */
export function relativeTime(instant: number, now: number): string {
	const distance = instant - now;
	const [unit, size] = UNITS.find(([, ms]) => Math.abs(distance) >= ms) ?? UNITS[2];
	const count = Math.trunc(distance / size);
	if (count === 0) return distance >= 0 ? "in less than a minute" : "less than a minute ago";
	return new Intl.RelativeTimeFormat("en", { numeric: "always" }).format(count, unit);
}

export function sendTime(instant: number, ownerZone: string, now: number): SendTime {
	const dateTime = new Date(instant).toISOString();
	const relative = relativeTime(instant, now);
	let owner: string;
	try {
		owner = localText(renderLocalWallTime(instant, ownerZone), ownerZone);
	} catch {
		return Object.freeze({
			dateTime,
			owner: `${dateTime.slice(0, 16).replace("T", " ")} (UTC)`,
			device: null,
			relative,
		});
	}
	let device: string | null = null;
	const zone = deviceZone();
	if (zone !== null && zone !== ownerZone) {
		try {
			device = localText(renderLocalWallTime(instant, zone), zone);
		} catch {
			// A device zone that the shared rules refuse adds nothing to the owner's own time.
		}
	}
	return Object.freeze({ dateTime, owner, device, relative });
}
