import type { ScheduleAt } from "@draftyak/protocol/snapshot";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createSchedulingNoticeController,
	type SchedulingNoticeController,
} from "../../src/desktop-scheduling/notice-controller.ts";
import {
	ScheduleSendForm,
	type ScheduleSendFormProps,
} from "../../src/desktop-scheduling/ScheduleSendForm.tsx";
import { sidecar } from "./sends-fixture.ts";

const NOW = Date.parse("2026-12-18T16:00:20Z");
const ZONE = "America/Chicago";
const settings: ScheduleSendFormProps["settings"] = {
	zone: ZONE,
	workingHours: { days: ["mon", "tue", "wed", "thu", "fri"], start: "09:00", end: "17:00" },
};
const APPROVE = "Continue to approval";

let requested = vi.fn<(schedule: ScheduleAt) => void>();

async function notice(acknowledgedAt: number | null): Promise<SchedulingNoticeController> {
	const controller = createSchedulingNoticeController({
		getSchedulingNotice: async () => ({ acknowledgedAt }),
		acknowledgeSchedulingNotice: async () => ({ acknowledgedAt: 7 }),
	});
	await controller.load();
	return controller;
}

function form(controller: SchedulingNoticeController, props: Partial<ScheduleSendFormProps> = {}) {
	return createElement(ScheduleSendForm, {
		settings,
		scheduling: sidecar,
		notice: controller,
		accountMode: "full",
		isReply: true,
		onRequestApproval: requested,
		...props,
	});
}

const press = (name: string): void => {
	fireEvent.click(screen.getByRole("button", { name }));
};
const pressed = (name: string) =>
	screen.getByRole("button", { name }).getAttribute("aria-pressed") === "true";
const problem = () => screen.queryByRole("alert")?.getAttribute("data-error-code") ?? null;
function custom(wall: string): void {
	fireEvent.change(screen.getByLabelText("Local date and time"), { target: { value: wall } });
}

beforeEach(() => {
	requested = vi.fn<(schedule: ScheduleAt) => void>();
	vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("scheduling a message", () => {
	it("hands over exactly the chosen time, lateness and reply hold", async () => {
		render(form(await notice(1)));
		press("Monday at 09:00");
		expect(pressed("Monday at 09:00")).toBe(true);
		expect(screen.getByText("Monday 2026-12-21 09:00 (UTC-06:00, America/Chicago)")).toBeTruthy();
		fireEvent.change(screen.getByLabelText("How late it may go out"), {
			target: { value: "14400" },
		});
		press(APPROVE);
		const schedule = {
			kind: "at",
			notBefore: Date.parse("2026-12-21T15:00:00Z"),
			zone: ZONE,
			localWallTime: "2026-12-21T09:00-06:00",
			latenessSec: 14_400,
			holdIfNewInbound: true,
		};
		expect(requested).toHaveBeenCalledExactlyOnceWith(schedule);
		fireEvent.click(screen.getByLabelText("Don't send it if a new reply arrives first"));
		press(APPROVE);
		expect(requested).toHaveBeenLastCalledWith({ ...schedule, holdIfNewInbound: false });
		expect(screen.getByText(/^Nothing is scheduled until you approve/)).toBeTruthy();
	});

	it("doesn't offer a reply hold for a new conversation", async () => {
		render(form(await notice(1), { isReply: false }));
		expect(screen.queryByRole("checkbox")).toBeNull();
		press("In one hour");
		press(APPROVE);
		expect(requested.mock.calls[0]?.[0]).toMatchObject({
			localWallTime: "2026-12-18T11:01-06:00",
			latenessSec: 3600,
			holdIfNewInbound: false,
		});
	});

	it("starts from the window that the message already had", async () => {
		render(form(await notice(1), { initial: { latenessSec: 86_400, holdIfNewInbound: false } }));
		press("In one hour");
		press(APPROVE);
		expect(requested.mock.calls[0]?.[0]).toMatchObject({
			latenessSec: 86_400,
			holdIfNewInbound: false,
		});
	});

	it("forgets a chosen time as soon as another one is typed", async () => {
		render(form(await notice(1)));
		press(APPROVE);
		expect(problem()).toBe("no_time");
		custom("2026-12-22T08:15");
		press("Use this time");
		expect(screen.getByText("Tuesday 2026-12-22 08:15 (UTC-06:00, America/Chicago)")).toBeTruthy();
		custom("2026-12-22T08:30");
		press(APPROVE);
		expect(problem()).toBe("no_time");
		press("Tomorrow at 09:00");
		expect(screen.getByLabelText<HTMLInputElement>("Local date and time").value).toBe("");
		custom("2026-12-22T08:45");
		expect(pressed("Tomorrow at 09:00")).toBe(false);
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
	});

	it("needs an explicit choice when the clock repeats or skips the time", async () => {
		vi.setSystemTime(Date.parse("2026-10-30T16:00:00Z"));
		render(form(await notice(1)));
		custom("2026-11-01T01:30");
		press("Use this time");
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
		press("Use second occurrence (UTC-06:00)");
		press(APPROVE);
		expect(requested.mock.calls[0]?.[0]).toMatchObject({
			notBefore: Date.parse("2026-11-01T07:30:00Z"),
			localWallTime: "2026-11-01T01:30-06:00",
		});
	});

	it("refuses a time that is too close or too far, also when the clock has moved on", async () => {
		render(form(await notice(1)));
		custom("2026-12-18T10:01");
		press("Use this time");
		expect(problem()).toBe("too_soon");
		custom("2027-01-18T10:01");
		press("Use this time");
		expect(problem()).toBe("too_far");
		press(APPROVE);
		press("In one hour");
		expect(problem()).toBeNull();
		vi.setSystemTime(NOW + 3_600_000);
		press(APPROVE);
		expect(problem()).toBe("too_soon");
		expect(requested).not.toHaveBeenCalled();
		// The same button now stands for a time that is an hour ahead again.
		press("In one hour");
		press(APPROVE);
		expect(requested.mock.calls[0]?.[0]).toMatchObject({ localWallTime: "2026-12-18T12:01-06:00" });
	});

	it("drops a time chosen in a zone that is no longer the owner's", async () => {
		const controller = await notice(1);
		const view = render(form(controller));
		press("Tomorrow at 09:00");
		view.rerender(form(controller, { settings: { ...settings, zone: "Europe/London" } }));
		press(APPROVE);
		expect(problem()).toBe("no_time");
		expect(requested).not.toHaveBeenCalled();
	});

	it("offers nothing for a read-only account", async () => {
		render(form(await notice(1), { accountMode: "read_only" }));
		expect(screen.queryAllByRole("button")).toEqual([]);
		expect(screen.getByText(/^This account is read-only/)).toBeTruthy();
	});

	it("offers no time where local times can't be computed", async () => {
		vi.stubGlobal("Temporal", undefined);
		render(form(await notice(1)));
		expect(screen.getByRole("alert").getAttribute("data-error-code")).toBe(
			"SCHEDULING_UNAVAILABLE",
		);
		expect(screen.queryByRole("button", { name: "In one hour" })).toBeNull();
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
	});

	it("does nothing while it is disabled", async () => {
		const controller = await notice(1);
		const view = render(form(controller));
		press("Tomorrow at 09:00");
		view.rerender(form(controller, { disabled: true }));
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
	});
});

describe("what the owner is told before scheduling", () => {
	const limits = /only while this computer is on, awake and online, with DraftYak running/;

	it("asks for one acknowledgement, which doesn't request anything", async () => {
		render(form(await notice(null)));
		press("Tomorrow at 09:00");
		expect(screen.getAllByText(limits)).toHaveLength(1);
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
		await act(async () => press("I understand"));
		expect(screen.queryByRole("button", { name: "I understand" })).toBeNull();
		expect(requested).not.toHaveBeenCalled();
		// The limits stay on screen for every message.
		expect(screen.getAllByText(limits)).toHaveLength(1);
		press(APPROVE);
		expect(requested).toHaveBeenCalledOnce();
	});

	it("asks the hub itself whether the notice was read", async () => {
		const controller = createSchedulingNoticeController({
			getSchedulingNotice: async () => ({ acknowledgedAt: 3 }),
			acknowledgeSchedulingNotice: async () => ({ acknowledgedAt: 3 }),
		});
		render(form(controller));
		expect(screen.getByText("Checking whether you have read this.")).toBeTruthy();
		await act(() => vi.waitFor(() => expect(controller.getSnapshot().status).toBe("acknowledged")));
		press("Tomorrow at 09:00");
		press(APPROVE);
		expect(requested).toHaveBeenCalledOnce();
	});

	it("stays closed while the acknowledgement can't be read", async () => {
		const answers = [Promise.reject(new Error("DYTEST offline")), { acknowledgedAt: 3 }];
		const controller = createSchedulingNoticeController({
			getSchedulingNotice: async () => (await answers.shift()) ?? { acknowledgedAt: null },
			acknowledgeSchedulingNotice: async () => ({ acknowledgedAt: null }),
		});
		await controller.load();
		render(form(controller));
		press("Tomorrow at 09:00");
		press(APPROVE);
		expect(requested).not.toHaveBeenCalled();
		await act(async () => press("Try again"));
		press(APPROVE);
		expect(requested).toHaveBeenCalledOnce();
	});

	it("names the hub's computer in service mode, without the desktop notice", async () => {
		render(
			form(await notice(null), {
				scheduling: { mode: "service", scheduler: "unavailable", syncPaused: false },
			}),
		);
		expect(screen.getByText(/only while the computer that runs your hub is on/)).toBeTruthy();
		expect(screen.getByText(/^Scheduled sending isn't running right now/)).toBeTruthy();
		press("Tomorrow at 09:00");
		press(APPROVE);
		expect(requested).toHaveBeenCalledOnce();
	});

	it("uses the desktop limits while the hub's mode is unknown", async () => {
		render(form(await notice(null), { scheduling: null }));
		expect(screen.getAllByText(limits)).toHaveLength(1);
		expect(screen.getByText(/isn't sent late. It needs your approval again/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "I understand" })).toBeTruthy();
	});
});
