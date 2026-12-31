import * as z from "zod";
import { DISPLAY_NAME_HIDDEN_RANGES } from "../display-name-ranges.ts";
import { IanaZone } from "../tool-v1/kinds.ts";
import { bodyText } from "./common.ts";
import { uniqueItems } from "./fields.ts";

// tool-v1's definition, re-exported as the same object.
export { IanaZone };

const weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof weekdays)[number];
export const Weekday: z.ZodEnum<z.core.util.ToEnum<Weekday>> = z
	.enum(weekdays)
	.meta({ id: "draftyak.entities.Weekday" });

const HOUR_MINUTE = "(?:[01][0-9]|2[0-3]):[0-5][0-9]";

export const WorkingHours: z.ZodObject<
	{ days: z.ZodArray<typeof Weekday>; start: z.ZodString; end: z.ZodString },
	z.core.$strict
> = z
	.strictObject({
		days: uniqueItems(z.array(Weekday).min(1)),
		start: z
			.string()
			.length(5)
			.regex(new RegExp(`^${HOUR_MINUTE}$`)),
		end: z
			.string()
			.length(5)
			.regex(new RegExp(`^(?:${HOUR_MINUTE}|24:00)$`)),
	})
	.refine(({ start, end }) => start < end, { message: "start is before end" })
	.meta({
		id: "draftyak.entities.WorkingHours",
		description:
			"The owner's working days and hours, HH:mm in their zone, start before end; the default " +
			"is mon to fri, 09:00 to 17:00.",
	});
export type WorkingHours = z.infer<typeof WorkingHours>;

/** A send snapshot takes a footer of at most this many characters. */
export const MAX_FOOTER_CHARACTERS = 10_000;

// What a display name refuses, except the line feed.
const LINE_FEED = 0x0a;
const HIDDEN = `[${DISPLAY_NAME_HIDDEN_RANGES.flatMap(([first, last]) =>
	first < LINE_FEED && LINE_FEED < last
		? [
				[first, LINE_FEED - 1],
				[LINE_FEED + 1, last],
			]
		: [[first, last]],
)
	.map((range) => range.map((point) => String.fromCodePoint(point)).join("-"))
	.join("")}]`;
const hidden = new RegExp(HIDDEN, "u");

export const OwnerSettings: z.ZodObject<
	{
		zone: typeof IanaZone;
		workingHours: typeof WorkingHours;
		footer: z.ZodOptional<z.ZodString>;
	},
	z.core.$strict
> = z
	.strictObject({
		zone: IanaZone,
		workingHours: WorkingHours,
		footer: bodyText(MAX_FOOTER_CHARACTERS)
			.refine((text) => !hidden.test(text), { message: "holds a hidden code point" })
			.meta({
				not: { pattern: HIDDEN },
				description:
					"The plain text under every message that the owner sends, in NFC with LF line ends " +
					"and no other code point that a display name refuses. Stored or answered settings " +
					"without it have no footer. Saved settings without it leave the stored footer as it " +
					"is, and an empty one removes it.",
			})
			.optional(),
	})
	.meta({
		id: "draftyak.entities.OwnerSettings",
		description:
			"The owner's time zone, which schedules and lookups use, working hours and footer.",
	});
export type OwnerSettings = z.infer<typeof OwnerSettings>;

/**
 * What the hub stores when `save` arrives over `stored`. A client that doesn't know the footer
 * leaves it out, so that keeps the stored one. An empty footer removes it.
 */
export function mergeOwnerSettings(
	stored: OwnerSettings | undefined,
	save: OwnerSettings,
): OwnerSettings {
	const { footer = stored?.footer, ...rest } = save;
	return footer ? { ...rest, footer } : rest;
}
