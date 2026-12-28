import type { ChannelDenialCode } from "./channel/index.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** An instance's denials that are recorded one by one, whatever their codes. */
const MAX_SINGLE_DENIALS = 20;
/** More denials than this are misuse. */
const MAX_DENIALS_A_MINUTE = 100;
const MAX_DENIALS_AN_HOUR = 1_000;
/** What is recorded once an hour's denials have passed one of these counts. */
const PASSED: ReadonlyMap<number, ChannelDenialCode> = new Map([
	[100, "more_than_100"],
	[1_000, "more_than_1000"],
]);

export interface DenialCount {
	/** What the audit log gets for this denial, if anything. */
	readonly records: readonly ChannelDenialCode[];
	/** True for the denial that is one too many, at most once an hour. */
	readonly misuse: boolean;
}
interface Denied {
	readonly codes: Set<ChannelDenialCode>;
	singles: number;
	minuteStart: number;
	minute: number;
	hour: number;
	/** Whether this hour has its record for the denials that have none of their own. */
	more: boolean;
	reported: boolean;
}

/**
 * Decides which denials are recorded. Audit rows are never deleted and each send reads them all, so
 * an instance that repeats refused requests adds only a few. Its first denials and the first of each
 * code are recorded. All others share one record an hour, with another past each count. That starts
 * anew once an hour has passed without a denial.
 */
export class DenialCounts {
	readonly #denied = new Map<string, Denied>();
	#hourStart: number;
	constructor(now: number) {
		this.#hourStart = now;
	}

	add(instance: string, code: ChannelDenialCode, now: number): DenialCount {
		this.#startHour(now);
		let denied = this.#denied.get(instance);
		if (!denied) {
			denied = {
				codes: new Set(),
				singles: 0,
				minuteStart: now,
				minute: 0,
				hour: 0,
				more: false,
				reported: false,
			};
			this.#denied.set(instance, denied);
		}
		if (now - denied.minuteStart >= MINUTE_MS) {
			denied.minuteStart = now;
			denied.minute = 0;
		}
		denied.minute++;
		denied.hour++;
		const records: ChannelDenialCode[] = [];
		if (denied.singles < MAX_SINGLE_DENIALS || !denied.codes.has(code)) {
			denied.singles++;
			denied.codes.add(code);
			records.push(code);
		} else if (!denied.more) {
			denied.more = true;
			records.push("more_unrecorded");
		}
		const passed = PASSED.get(denied.hour - 1);
		if (passed) records.push(passed);
		const misuse =
			!denied.reported &&
			(denied.minute > MAX_DENIALS_A_MINUTE || denied.hour > MAX_DENIALS_AN_HOUR);
		denied.reported ||= misuse;
		return { records, misuse };
	}
	#startHour(now: number): void {
		const passed = now - this.#hourStart;
		if (passed < HOUR_MS) return;
		this.#hourStart = now;
		for (const [instance, denied] of this.#denied)
			if (denied.hour === 0 || passed >= 2 * HOUR_MS) this.#denied.delete(instance);
			else {
				denied.hour = 0;
				denied.more = false;
				denied.reported = false;
			}
	}
}
