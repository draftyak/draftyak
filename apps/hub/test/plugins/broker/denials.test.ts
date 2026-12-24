import { describe, expect, it } from "vitest";
import type { ChannelDenialCode } from "../../../src/plugins/broker/channel/index.ts";
import { DenialCounts } from "../../../src/plugins/broker/denials.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const singles = (count: number, code: ChannelDenialCode = "off_profile") =>
	Array.from({ length: count }, () => code);

/** One day of the same denial, so many a minute: what each hour records, and the minutes reported. */
function day(perMinute: number) {
	const counts = new DenialCounts(0);
	const hours = Array.from({ length: 24 }, (): ChannelDenialCode[] => []);
	const reported: number[] = [];
	for (let minute = 0; minute < 24 * 60; minute++)
		for (let each = 0; each < perMinute; each++) {
			const { records, misuse } = counts.add("one", "off_profile", minute * MINUTE + each);
			hours[Math.floor(minute / 60)]?.push(...records);
			if (misuse) reported.push(minute);
		}
	return { hours, reported };
}

describe("the denials of one instance", () => {
	it.each([
		[1, ["more_unrecorded"], undefined],
		[16, ["more_unrecorded", "more_than_100"], undefined],
		[21, ["more_unrecorded", "more_than_100", "more_than_1000"], 47],
		[100, ["more_unrecorded", "more_than_100", "more_than_1000"], 10],
		[101, ["more_unrecorded", "more_than_100", "more_than_1000"], 0],
	])("at %i a minute add 20 rows and then a few an hour", (perMinute, hourly, reportedAt) => {
		const { hours, reported } = day(perMinute);
		expect(hours).toEqual([
			[...singles(20), ...hourly],
			...Array.from({ length: 23 }, () => hourly),
		]);
		expect(reported).toEqual(
			reportedAt === undefined ? [] : hours.map((_records, hour) => hour * 60 + reportedAt),
		);
	});

	it("are recorded once more for each code that is new", () => {
		const counts = new DenialCounts(0);
		const add = (code: ChannelDenialCode) => counts.add("one", code, 0).records;
		for (const code of singles(20)) expect(add(code)).toEqual([code]);
		expect(add("hub_only")).toEqual(["hub_only"]);
		expect(add("hub_only")).toEqual(["more_unrecorded"]);
		expect(add("gmail_batch")).toEqual(["gmail_batch"]);
		expect([add("gmail_batch"), add("off_profile")]).toEqual([[], []]);
	});

	it.each([
		["go on", 2 * HOUR - 1, ["more_unrecorded"]],
		["start anew after an hour without one", 2 * HOUR, ["off_profile"]],
	])("%s", (_name, next, records) => {
		const counts = new DenialCounts(0);
		for (const code of singles(21)) counts.add("one", code, HOUR - 1);
		expect(counts.add("one", "off_profile", next).records).toEqual(records);
	});

	it("say nothing about another instance", () => {
		const counts = new DenialCounts(0);
		for (const code of singles(500)) counts.add("one", code, 0);
		expect(counts.add("two", "off_profile", 0)).toEqual({
			records: ["off_profile"],
			misuse: false,
		});
		counts.add("two", "off_profile", HOUR);
		expect(counts.add("one", "off_profile", 2 * HOUR).records).toEqual(["off_profile"]);
	});
});
