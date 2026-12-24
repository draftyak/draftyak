import { describe, expect, it } from "vitest";
import { displayTime } from "../../src/inbox/presentation.ts";

describe("inbox timestamp presentation", () => {
	it.each([
		["1970-01-01T00:00:00.000Z", "1970-01-01 00:00:00 UTC"],
		["2030-04-10T15:06:07.264Z", "2030-04-10 15:06:07 UTC"],
		["2030-04-10T15:06:59.999Z", "2030-04-10 15:06:59 UTC"],
		["+275760-09-13T00:00:00.000Z", "+275760-09-13 00:00:00 UTC"],
	])("shows readable UTC for %s and retains the exact datetime", (dateTime, text) => {
		expect(displayTime(Date.parse(dateTime))).toEqual({ text, dateTime });
	});

	it.each([null, Number.NaN, Number.MAX_SAFE_INTEGER])(
		"reports unavailable time for %s",
		(value) => {
			expect(displayTime(value)).toEqual({ text: "Time unavailable", dateTime: null });
		},
	);
});
