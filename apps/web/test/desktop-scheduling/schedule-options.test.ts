// @vitest-environment node
import { renderLocalWallTime } from "@draftyak/protocol/schedule";
import { Schedule } from "@draftyak/protocol/snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	LATENESS_LABELS,
	scheduleAt,
	schedulePresets,
	scheduleProblem,
} from "../../src/desktop-scheduling/schedule-options.ts";
import { relativeTime, sendTime } from "../../src/desktop-scheduling/send-times.ts";
import type { OwnerSettingsEdit } from "../../src/settings/OwnerSettingsField.tsx";

const WORKDAYS = ["mon", "tue", "wed", "thu", "fri"] as const;
const settings = (
	zone: string,
	days: OwnerSettingsEdit["workingHours"]["days"] = WORKDAYS,
	start = "09:00",
): OwnerSettingsEdit => ({ zone, workingHours: { days, start, end: "24:00" } });
const offered = (now: string, value: OwnerSettingsEdit) =>
	schedulePresets(Date.parse(now), value).map(({ label, selection }) => [
		label,
		selection.localWallTime,
	]);

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("quick choices for a send time", () => {
	it("offer one hour, tomorrow and the next working day in the owner's zone", () => {
		// 21:10 on Thursday in Chicago, where it is already Friday in UTC.
		expect(offered("2026-12-18T03:10:20Z", settings("America/Chicago"))).toEqual([
			["In one hour", "2026-12-17T22:11-06:00"],
			["Tomorrow at 09:00", "2026-12-18T09:00-06:00"],
		]);
		expect(offered("2026-12-18T16:00:00Z", settings("America/Chicago"))).toEqual([
			["In one hour", "2026-12-18T11:00-06:00"],
			["Tomorrow at 09:00", "2026-12-19T09:00-06:00"],
			["Monday at 09:00", "2026-12-21T09:00-06:00"],
		]);
		expect(offered("2026-12-23T16:00:00Z", settings("Europe/London", ["wed"], "13:30"))).toEqual([
			["In one hour", "2026-12-23T17:00+00:00"],
			["Tomorrow at 13:30", "2026-12-24T13:30+00:00"],
			["Wednesday at 13:30", "2026-12-30T13:30+00:00"],
		]);
	});

	it.each([
		["skips", "2026-03-07T18:00:00Z", "02:30"],
		["repeats", "2026-10-31T18:00:00Z", "01:30"],
	])("leave out a time that the clock change %s", (_change, now, start) => {
		const labels = (days: OwnerSettingsEdit["workingHours"]["days"]) =>
			offered(now, settings("America/New_York", days, start)).map(([label]) => label);
		expect(labels(["sun"])).toEqual(["In one hour"]);
		expect(labels(["mon"])).toEqual(["In one hour", `Monday at ${start}`]);
	});

	it("are missing where local times can't be computed", () => {
		vi.stubGlobal("Temporal", undefined);
		expect(offered("2026-12-18T16:00:00Z", settings("America/Chicago"))).toEqual([]);
	});

	it("name the instant that their local time stands for", () => {
		const presets = schedulePresets(
			Date.parse("2026-12-18T16:00:30Z"),
			settings("Australia/Lord_Howe"),
		);
		expect(presets).toHaveLength(3);
		for (const { selection } of presets) {
			expect(selection.notBefore % 60_000).toBe(0);
			expect(renderLocalWallTime(selection.notBefore, selection.zone)).toBe(
				selection.localWallTime,
			);
			expect(Object.isFrozen(selection)).toBe(true);
		}
	});
});

describe("a chosen schedule", () => {
	const now = Date.parse("2026-12-18T16:00:00Z");

	it("has to lie between one minute and 30 days ahead", () => {
		const days30 = 30 * 86_400_000;
		expect(scheduleProblem(now + 59_999, now)).toBe("too_soon");
		expect(scheduleProblem(now + 60_000, now)).toBeNull();
		expect(scheduleProblem(now + days30, now)).toBeNull();
		expect(scheduleProblem(now + days30 + 1, now)).toBe("too_far");
	});

	it.each([...LATENESS_LABELS.keys()])("keeps the exact choices with %d s of lateness", (late) => {
		const selection = schedulePresets(now, settings("America/Chicago"))[1]?.selection;
		if (selection === undefined) throw new Error("DYTEST preset missing");
		const schedule = scheduleAt(selection, late, false);
		expect(Schedule.parse(schedule)).toEqual({
			kind: "at",
			...selection,
			latenessSec: late,
			holdIfNewInbound: false,
		});
		expect(Object.isFrozen(schedule)).toBe(true);
	});
});

describe("the text of a send time", () => {
	const instant = Date.parse("2026-12-24T15:00:00Z");
	const now = Date.parse("2026-12-23T12:00:00Z");

	function deviceIn(timeZone: string): void {
		const actual = new Intl.DateTimeFormat().resolvedOptions();
		vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
			...actual,
			timeZone,
		});
	}

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("gives the owner's local time, offset, zone and distance", () => {
		deviceIn("America/Chicago");
		expect(sendTime(instant, "America/Chicago", now)).toEqual({
			dateTime: "2026-12-24T15:00:00.000Z",
			owner: "Thursday 2026-12-24 09:00 (UTC-06:00, America/Chicago)",
			device: null,
			relative: "in 1 day",
		});
	});

	it("adds this device's clock when its zone differs", () => {
		deviceIn("Asia/Tokyo");
		expect(sendTime(instant, "America/Chicago", now)).toMatchObject({
			owner: "Thursday 2026-12-24 09:00 (UTC-06:00, America/Chicago)",
			device: "Friday 2026-12-25 00:00 (UTC+09:00, Asia/Tokyo)",
		});
		deviceIn("DYTEST/Nowhere");
		expect(sendTime(instant, "America/Chicago", now).device).toBeNull();
	});

	it("falls back to UTC without local time support", () => {
		vi.stubGlobal("Temporal", undefined);
		expect(sendTime(instant, "America/Chicago", now)).toMatchObject({
			owner: "2026-12-24 15:00 (UTC)",
			device: null,
		});
	});

	it.each([
		[0, "in less than a minute"],
		[59_999, "in less than a minute"],
		[-59_999, "less than a minute ago"],
		[60_000, "in 1 minute"],
		[3_599_999, "in 59 minutes"],
		[-7_200_000, "2 hours ago"],
		[172_800_000, "in 2 days"],
	])("describes %d ms from now as %s", (distance, text) => {
		expect(relativeTime(now + distance, now)).toBe(text);
	});
});
