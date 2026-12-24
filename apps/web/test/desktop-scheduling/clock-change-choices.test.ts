import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ScheduleTimeField,
	type ScheduleTimeSelection,
} from "../../src/scheduling/ScheduleTimeField.tsx";

const CHANGE_ACTION = /(?:before|after) the change/;
const view = (
	ownerZone: string,
	onSelect: (selection: ScheduleTimeSelection) => void,
	disabled = false,
) => createElement(ScheduleTimeField, { ownerZone, onSelect, disabled });

function input(): HTMLInputElement {
	return screen.getByLabelText<HTMLInputElement>("Local date and time");
}
function enter(wall: string): void {
	fireEvent.change(input(), { target: { value: wall } });
	fireEvent.click(screen.getByRole("button", { name: "Use this time" }));
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

// Instants computed from the IANA rules for each zone, not from the component.
const GAPS = [
	[
		"2026-03-08T02:30",
		"America/New_York",
		["2026-03-08 01:30", "-05:00", 1_772_951_400_000],
		["2026-03-08 03:30", "-04:00", 1_772_955_000_000],
	],
	[
		"2026-03-29T01:30",
		"Europe/London",
		["2026-03-29 00:30", "+00:00", 1_774_744_200_000],
		["2026-03-29 02:30", "+01:00", 1_774_747_800_000],
	],
	[
		"2026-10-04T02:15",
		"Australia/Lord_Howe",
		["2026-10-04 01:45", "+10:30", 1_791_040_500_000],
		["2026-10-04 02:45", "+11:00", 1_791_042_300_000],
	],
	[
		"2026-04-24T00:30",
		"Africa/Cairo",
		["2026-04-23 23:30", "+02:00", 1_776_979_800_000],
		["2026-04-24 01:30", "+03:00", 1_776_983_400_000],
	],
] as const;

describe.each(GAPS)("skipped local time %s in %s", (wall, zone, before, after) => {
	it.each([
		["before", before],
		["after", after],
	] as const)("selects the time %s the change only when it is chosen", (side, expected) => {
		const selected = vi.fn<(selection: ScheduleTimeSelection) => void>();
		render(view(zone, selected));
		enter(wall);
		expect(screen.getByRole("alert").getAttribute("data-error-code")).toBe(
			"NONEXISTENT_LOCAL_TIME",
		);
		expect(selected).not.toHaveBeenCalled();
		expect(screen.queryByLabelText("Selected local time")).toBeNull();
		expect(
			screen.getAllByRole("button", { name: CHANGE_ACTION }).map((button) => button.textContent),
		).toEqual([
			`Use ${before[0]} before the change (UTC${before[1]})`,
			`Use ${after[0]} after the change (UTC${after[1]})`,
		]);

		const [local, offset, notBefore] = expected;
		fireEvent.click(
			screen.getByRole("button", { name: `Use ${local} ${side} the change (UTC${offset})` }),
		);
		const localWallTime = `${local.replace(" ", "T")}${offset}`;
		expect(selected).toHaveBeenCalledExactlyOnceWith({ notBefore, zone, localWallTime });
		expect(Object.isFrozen(selected.mock.calls[0]?.[0])).toBe(true);
		expect(screen.getByLabelText("Selected local time").textContent).toBe(localWallTime);
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryAllByRole("button", { name: CHANGE_ACTION })).toHaveLength(0);

		// The field now shows the real time, so using it again picks the same instant.
		expect(input().value).toBe(local.replace(" ", "T"));
		fireEvent.click(screen.getByRole("button", { name: "Use this time" }));
		expect(selected).toHaveBeenCalledTimes(2);
		expect(selected).toHaveBeenLastCalledWith({ notBefore, zone, localWallTime });
	});
});

describe("skipped local time choices", () => {
	const [wall, zone, before] = GAPS[0];
	const beforeAction = `Use ${before[0]} before the change (UTC${before[1]})`;

	it("never picks a side on Enter", () => {
		const selected = vi.fn<(selection: ScheduleTimeSelection) => void>();
		render(view(zone, selected));
		fireEvent.change(input(), { target: { value: wall } });
		fireEvent.keyDown(input(), { key: "Enter", code: "Enter" });
		fireEvent.keyDown(input(), { key: "Enter", code: "Enter" });
		expect(screen.getAllByRole("button", { name: CHANGE_ACTION })).toHaveLength(2);
		expect(selected).not.toHaveBeenCalled();
	});

	it("drops the choices when the time is edited", () => {
		const selected = vi.fn<(selection: ScheduleTimeSelection) => void>();
		render(view(zone, selected));
		enter(wall);
		const stale = screen.getByRole("button", { name: beforeAction });
		fireEvent.change(input(), { target: { value: "2026-03-08T04:00" } });
		expect(screen.queryAllByRole("button", { name: CHANGE_ACTION })).toHaveLength(0);
		fireEvent.click(stale);
		expect(selected).not.toHaveBeenCalled();
	});

	it("keeps a pending choice unusable while the field is disabled", () => {
		const selected = vi.fn<(selection: ScheduleTimeSelection) => void>();
		const rendered = render(view(zone, selected));
		enter(wall);
		const pending = screen.getByRole("button", { name: beforeAction });
		rendered.rerender(view(zone, selected, true));
		fireEvent.click(pending);
		rendered.rerender(view(zone, selected));
		expect(screen.queryAllByRole("button", { name: CHANGE_ACTION })).toHaveLength(0);
		expect(selected).not.toHaveBeenCalled();
	});

	it("selects nothing when local time support disappears before the choice", () => {
		const selected = vi.fn<(selection: ScheduleTimeSelection) => void>();
		render(view(zone, selected));
		enter(wall);
		const choice = screen.getByRole("button", { name: beforeAction });
		vi.stubGlobal("Temporal", undefined);
		fireEvent.click(choice);
		expect(selected).not.toHaveBeenCalled();
		expect(screen.queryByLabelText("Selected local time")).toBeNull();
	});
});
