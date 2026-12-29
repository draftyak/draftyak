import * as z from "zod";
import { CALENDAR_DATE_PATTERN } from "./date-pattern.ts";
import { UtcMs } from "./scalars.ts";
import { IanaZone } from "./tool-v1/kinds.ts";

export interface ScheduleNow {
	readonly kind: "now";
}
export interface ScheduleAt {
	readonly kind: "at";
	readonly notBefore: number;
	readonly zone: string;
	readonly localWallTime: string;
	readonly latenessSec: 900 | 3600 | 14400 | 86400;
	readonly holdIfNewInbound: boolean;
}
export type Schedule = ScheduleNow | ScheduleAt;

// Resolution, DST rejection and matching this display time to notBefore belong to M1.18.
const WALL = new RegExp(
	`^(?:${CALENDAR_DATE_PATTERN})T(?:[01][0-9]|2[0-3]):[0-5][0-9][+-](?:[01][0-9]|2[0-3]):[0-5][0-9]$`,
);
export const Schedule: z.ZodType<Schedule> = z
	.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("now") }),
		z.strictObject({
			kind: z.literal("at"),
			notBefore: UtcMs,
			zone: IanaZone,
			localWallTime: z
				.string()
				.length(22)
				.regex(WALL)
				.refine((value) => !value.endsWith("-00:00"))
				.meta({ not: { pattern: "-00:00$" } }),
			latenessSec: z.union([z.literal(900), z.literal(3600), z.literal(14400), z.literal(86400)]),
			holdIfNewInbound: z.boolean(),
		}),
	])
	.meta({
		title: "Schedule",
		description:
			"A frozen send time; zone resolution and DST/instant agreement are checked before approval.",
	});
