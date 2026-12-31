// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopScreens } from "../../src/desktop/DesktopScreens.tsx";
import { DesktopShellError } from "../../src/desktop/desktop-bridge.ts";
import { BackupCard } from "../../src/recovery/BackupCard.tsx";
import {
	type BackupController,
	createBackupController,
} from "../../src/recovery/backup-controller.ts";
import type { BackupPort, BackupState } from "../../src/recovery/backup-port.ts";
import { backupText } from "../../src/recovery/backup-text.ts";
import { nativeBackup } from "../../src/recovery/native-backup.ts";
import {
	closeDesktopFixtures,
	desktopFixture,
	status,
	without,
} from "../desktop/desktop-fixtures.ts";
import { backupState, DAY, type FakeBackups, fakeBackups, NOW } from "./backup-fixture.ts";

const native = vi.hoisted(() => {
	class Channel {
		readonly receive: (message: unknown) => void;
		constructor(receive: (message: unknown) => void) {
			this.receive = receive;
		}
	}
	return { invoke: vi.fn(), isTauri: vi.fn(), Channel };
});
vi.mock("@tauri-apps/api/core", () => native);

const CANARY = "DYTEST-private-folder";
const controllers: BackupController[] = [];
const BACK_UP = "Back up now";
const CHOOSE = "Choose where to save it";
const STOP = "Stop the backup";

function controllerOf(port: BackupPort): BackupController {
	const controller = createBackupController(port, () => NOW);
	controllers.push(controller);
	return controller;
}
async function show(first: Partial<BackupState> = {}): Promise<FakeBackups> {
	const port = fakeBackups(backupState(first));
	render(createElement(BackupCard, { controller: controllerOf(port) }));
	await act(async () => {});
	return port;
}
async function change(port: FakeBackups, changes: Partial<BackupState>): Promise<void> {
	port.now = { ...port.now, ...changes };
	await act(async () => port.announce());
}
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const isOff = (name: string): boolean => button(name).getAttribute("aria-disabled") === "true";
const names = (): (string | null)[] =>
	screen.getAllByRole("button").map((each) => each.textContent);
const said = (): string => screen.getByRole("status").textContent ?? "";
const alerted = (): string | null => screen.queryByRole("alert")?.textContent ?? null;
const press = (name: string): Promise<void> => act(async () => void fireEvent.click(button(name)));

beforeEach(() => vi.resetAllMocks());
afterEach(async () => {
	cleanup();
	for (const controller of controllers.splice(0)) controller.close();
	vi.useRealTimers();
	await closeDesktopFixtures();
});

describe("the native app's backups", () => {
	function port(): BackupPort {
		native.isTauri.mockReturnValueOnce(true);
		const present = nativeBackup();
		if (present === null) throw new Error("DYTEST no native app");
		return present;
	}
	async function codeOf(call: Promise<unknown>): Promise<string> {
		const error = await call.then(
			() => undefined,
			(reason: unknown) => reason,
		);
		if (!(error instanceof DesktopShellError)) throw new Error("DYTEST not a shell error");
		return error.code;
	}

	it("are missing in a browser, which asks for nothing", () => {
		native.isTauri.mockReturnValueOnce(false);
		expect(nativeBackup()).toBeNull();
		expect(native.invoke).not.toHaveBeenCalled();
	});

	it.each([
		["state", "backup_state"],
		["start", "backup_start"],
		["choose", "backup_choose"],
		["stop", "backup_stop"],
	] as const)("are asked for %s without anything in it", async (method, command) => {
		for (const answer of [
			backupState({ last: null }),
			backupState({ step: "saving", percent: 40, silent: true }),
			backupState({ step: "waiting", code: "BACKUP_NO_PLACE" }),
		]) {
			native.invoke.mockResolvedValueOnce({ ...answer });
			const read = await port()[method]();
			expect(read).toEqual(answer);
			expect(Object.isFrozen(read)).toBe(true);
			expect(native.invoke).toHaveBeenLastCalledWith(command);
		}
	});

	it.each([
		null,
		undefined,
		"idle",
		[],
		{},
		{ ...backupState(), step: "approved" },
		{ ...backupState(), step: null },
		{ ...backupState(), percent: 101 },
		{ ...backupState(), percent: 0.5 },
		{ ...backupState(), percent: "40" },
		{ ...backupState(), silent: null },
		{ ...backupState(), code: `C:\\${CANARY}` },
		{ ...backupState(), code: undefined },
		{ ...backupState(), last: -1 },
		{ ...backupState(), last: 8.64e15 + 1 },
		{ ...backupState(), last: new Date(NOW) },
		{ ...backupState(), path: `/home/${CANARY}` },
	])("never pass on the unexpected answer %j", async (answer) => {
		native.invoke.mockResolvedValue(answer);
		const { state, start, choose, stop } = port();
		for (const call of [state, start, choose, stop])
			expect(await codeOf(call())).toBe("SHELL_STATE_INVALID");
	});

	it("refuse with a fixed code and nothing else", async () => {
		native.invoke.mockRejectedValueOnce("BACKUP_BUSY");
		expect(await codeOf(port().start())).toBe("BACKUP_BUSY");
		for (const reason of [new Error(CANARY), CANARY, "", undefined]) {
			native.invoke.mockRejectedValueOnce(reason);
			expect(await codeOf(port().start())).toBe("SHELL_UNAVAILABLE");
		}
	});

	it("announce each change until nobody listens", async () => {
		native.invoke.mockResolvedValueOnce(backupState());
		const changed = vi.fn();
		const stop = port().watch(changed);
		const [command, args] = native.invoke.mock.calls[0] ?? [];
		expect([command, Object.keys(args)]).toEqual(["backup_watch", ["channel"]]);
		await vi.waitFor(() => expect(changed.mock.calls).toEqual([[]]));
		args.channel.receive({ path: CANARY });
		expect(changed.mock.calls).toEqual([[], []]);
		stop();
		args.channel.receive(null);
		expect(changed).toHaveBeenCalledTimes(2);
	});
});

describe("the backup card", () => {
	it("shows when this computer last saved a backup", async () => {
		await show();
		expect(screen.getByText("2026-12-27 22:41:00 UTC").getAttribute("datetime")).toBe(
			"2026-12-27T22:41:00.000Z",
		);
		expect(document.querySelector(".backup-card__reminder")).toBeNull();
		expect([names(), isOff(BACK_UP), said(), alerted()]).toEqual([[BACK_UP], false, "", null]);
	});

	it.each([
		["there is none yet", null, /hasn't saved a backup of your hub yet/],
		["the last one is old", NOW - 30 * DAY - 1, /more than 30 days old/],
	])("reminds its owner when %s", async (_name, last, reminder) => {
		const port = await show({ last });
		expect(screen.getByText(reminder)).toBeTruthy();
		await change(port, { step: "making" });
		expect(screen.queryByText(reminder)).toBeNull();
		await change(port, { step: "idle", code: "BACKUP_SAVED", last: NOW });
		expect(screen.queryByText(reminder)).toBeNull();
	});

	it("doesn't remind of a backup that is 30 days old to the minute", async () => {
		await show({ last: NOW - 30 * DAY });
		expect(document.querySelector(".backup-card__reminder")).toBeNull();
	});

	it("only opens the window for the PIN, and says so while that is open", async () => {
		const port = await show({ code: "BACKUP_STOPPED" });
		expect(said()).toMatch(/was stopped/);
		const opening = port.hold("start");
		await press(BACK_UP);
		expect(said()).toBe("Opening the window that asks for your PIN.");
		await press(BACK_UP);
		port.now = backupState({ step: "approving", last: null });
		await act(async () => opening.resolve(port.now));
		expect(port.asked.filter((call) => call === "start")).toHaveLength(1);
		expect(said()).toMatch(/^Confirm the backup with your PIN/);
		expect(document.querySelector(".backup-card__reminder")).toBeNull();
		// Whoever lost sight of that window can have it opened anew.
		expect([names(), isOff(BACK_UP)]).toEqual([[BACK_UP], false]);
		await change(port, { step: "idle" });
		expect([said(), alerted(), isOff(BACK_UP)]).toEqual(["", null, false]);
		expect(document.querySelector(".backup-card__reminder")).not.toBeNull();
		await change(port, { step: "approving" });
		await change(port, { step: "making" });
		expect(said()).toMatch(/^Your hub makes the backup[.]/);
	});

	it("shows how far a backup is until its file is saved", async () => {
		const port = await show({ last: null });
		await press(BACK_UP);
		await change(port, { step: "making" });
		expect([names(), isOff(BACK_UP), isOff(STOP)]).toEqual([[BACK_UP, STOP], true, false]);
		await change(port, { step: "choosing" });
		expect(said()).toMatch(/^Choose where to save the backup/);
		expect(screen.queryByRole("progressbar")).toBeNull();
		await change(port, { step: "saving", percent: 40 });
		expect(said()).toBe("Saving the backup.");
		const bar = screen.getByRole("progressbar", { name: "Saved so far" });
		expect([bar.getAttribute("value"), bar.getAttribute("max")]).toEqual(["40", "100"]);
		await change(port, { step: "idle", percent: null, code: "BACKUP_SAVED", last: NOW });
		expect(said()).toMatch(/^The backup is saved[.] Only your recovery code opens it/);
		expect(screen.getByText("2026-12-28 22:41:00 UTC")).toBeTruthy();
		expect([names(), alerted()]).toEqual([[BACK_UP], null]);
	});

	it("lets its owner choose again after a closed dialog", async () => {
		const port = await show({ step: "waiting", code: "BACKUP_NO_PLACE" });
		expect(said()).toMatch(/^You chose no place, so nothing is saved yet/);
		expect([names(), alerted()]).toEqual([[BACK_UP, CHOOSE, STOP], null]);
		port.now = backupState({ step: "choosing" });
		await press(CHOOSE);
		expect(port.asked).toContain("choose");
		expect(names()).toEqual([BACK_UP, STOP]);
		await change(port, { step: "waiting", code: "BACKUP_NAME_TAKEN" });
		expect(alerted()).toMatch(
			/doesn't replace it.*Choose another name[.] Code: BACKUP_NAME_TAKEN$/,
		);
	});

	it("stops a backup without a word of alarm", async () => {
		const port = await show({ step: "saving", percent: 3 });
		port.now = backupState({ code: "BACKUP_STOPPED" });
		await press(STOP);
		expect(port.asked).toContain("stop");
		expect([said(), alerted()]).toEqual(["The backup was stopped, and nothing was saved.", null]);
	});

	it.each([
		["a full disk", "BACKUP_NO_SPACE", /^The disk is full, so nothing was saved[.]/],
		["a place that takes no file", "BACKUP_NOT_WRITABLE", /^DraftYak can't write a file there/],
		["a revoked device", "BACKUP_FORBIDDEN", /^Your hub doesn't let this computer have/],
		["an expired file", "BACKUP_GONE", /^Your hub doesn't have the backup any more/],
		["a changed part", "BACKUP_DAMAGED", /^What arrived isn't the backup that your hub made/],
		["a hub that can't make it", "BACKUP_NOT_MADE", /^Your hub couldn't make the backup/],
		["a hub that is gone", "BACKUP_HUB_SILENT", /^Your hub didn't answer for an hour/],
	])("says after %s that nothing was saved", async (_name, code, text) => {
		const port = await show({ step: "saving", percent: 80 });
		await change(port, { step: "idle", percent: null, code });
		expect(alerted()).toMatch(text);
		expect(alerted()).toContain("nothing was saved");
		expect(alerted()?.endsWith(`Code: ${code}`)).toBe(true);
		expect([said(), names(), isOff(BACK_UP)]).toEqual(["", [BACK_UP], false]);
	});

	it("says when the hub is silent and that the app keeps asking", async () => {
		const port = await show({ step: "saving", percent: 49 });
		await change(port, { silent: true });
		expect(said()).toMatch(/doesn't answer at the moment[.] DraftYak keeps asking[.]$/);
		expect(screen.getByRole("progressbar").getAttribute("value")).toBe("49");
		await change(port, { silent: false });
		expect(said()).toBe("Saving the backup.");
	});

	it.each([
		["UNAVAILABLE", /busy with another one, or it has no recovery code yet/],
		["PANEL_BUSY", /other window is still busy/],
		["DEVICE_CAPABILITY_MISSING", /Use a device that may change hub settings/],
		["HUB_UNREACHABLE", /Your hub didn't answer/],
	])("says why nothing begins after the refusal %s", async (code, text) => {
		const port = await show();
		port.hold("start").reject(new DesktopShellError(code));
		await press(BACK_UP);
		expect(alerted()).toMatch(text);
		expect(alerted()?.endsWith(`Code: ${code}`)).toBe(true);
		expect(isOff(BACK_UP)).toBe(false);
		await press(BACK_UP);
		expect(alerted()).toBeNull();
	});

	it("has words of its own for every code of the native app's backups", () => {
		const folder = resolve(import.meta.dirname, "../../../app/src-tauri/src");
		const source = ["backup.rs", "backup/native.rs"]
			.map((file) => readFileSync(resolve(folder, file), "utf8"))
			.join("");
		const codes = [...new Set(source.match(/(?<=")BACKUP_[A-Z_]+(?=")/g))];
		expect(codes).toHaveLength(14);
		const texts = codes.map(backupText);
		expect(new Set(texts).size).toBe(codes.length);
		expect(texts).not.toContain(backupText("SOMETHING_NEW"));
		for (const text of texts) expect(text).toMatch(/^[A-Z].*[.]$/);
	});
});

describe("the page's questions", () => {
	it("goes on asking while a backup is on its way and nothing is announced", async () => {
		vi.useFakeTimers();
		const port = await show({ step: "making" });
		port.now = backupState({ step: "saving", percent: 10 });
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(said()).toBe("Saving the backup.");
		port.now = backupState({ code: "BACKUP_SAVED" });
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(said()).toMatch(/^The backup is saved/);
		const asked = port.asked.length;
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(port.asked).toHaveLength(asked);
	});

	it("goes on asking until the native app has answered once", async () => {
		vi.useFakeTimers();
		const port = fakeBackups(backupState());
		port.hold("state").reject(new DesktopShellError("HUB_NOT_READY"));
		render(createElement(BackupCard, { controller: controllerOf(port) }));
		await act(async () => {});
		expect([said(), isOff(BACK_UP)]).toEqual(["Asking DraftYak about your backups.", true]);
		await press(BACK_UP);
		expect(port.asked).not.toContain("start");
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect([said(), isOff(BACK_UP)]).toEqual(["", false]);
	});

	it("never lets an older answer replace a newer one", async () => {
		const port = await show();
		const older = port.hold("state");
		await act(async () => port.announce());
		port.now = backupState({ step: "making" });
		await press(BACK_UP);
		expect(said()).toMatch(/^Your hub makes the backup/);
		const shown: unknown[] = [];
		const controller = controllers.at(-1);
		controller?.subscribe(() => shown.push(controller.getSnapshot().state?.step));
		await act(async () => older.resolve(backupState()));
		expect(said()).toMatch(/^Your hub makes the backup/);
		expect(new Set(shown)).toEqual(new Set(["making"]));
	});

	it("passes on one press at a time", async () => {
		const port = fakeBackups(backupState());
		const controller = controllerOf(port);
		controller.open();
		const opening = port.hold("start");
		for (const action of ["start", "start", "stop"] as const) controller.act(action);
		opening.resolve(port.now);
		await vi.waitFor(() => expect(controller.getSnapshot().asking).toBeNull());
		expect(port.asked.filter((call) => call !== "state")).toEqual(["start"]);
	});

	it("gives up on an answer that never comes", async () => {
		vi.useFakeTimers();
		const port = await show();
		port.hold("start");
		await press(BACK_UP);
		await act(() => vi.advanceTimersByTimeAsync(30_000));
		expect(alerted()).toMatch(/didn't answer in time.*Code: SHELL_TIMED_OUT$/);
		expect(isOff(BACK_UP)).toBe(false);
	});

	it("ends with the card, and begins again with the next one", async () => {
		vi.useFakeTimers();
		const port = fakeBackups(backupState({ step: "making" }));
		const controller = controllerOf(port);
		const view = render(createElement(BackupCard, { controller }));
		await act(async () => {});
		expect(port.watching).toBe(1);
		view.unmount();
		const asked = port.asked.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect([port.watching, port.asked.length]).toEqual([0, asked]);
		render(createElement(BackupCard, { controller }));
		await act(async () => {});
		expect([port.watching, port.asked.length]).toEqual([1, asked + 1]);
		controller.close();
		await vi.advanceTimersByTimeAsync(60_000);
		expect([port.watching, port.asked.length]).toEqual([0, asked + 1]);
	});
});

describe("the Security screen", () => {
	async function open(access = status, port: FakeBackups | null = fakeBackups(backupState())) {
		const input = desktopFixture();
		input.answers.status = access;
		const backup = port && controllerOf(port);
		render(createElement(DesktopScreens, { controller: input.controller, backup }));
		fireEvent.click(button("Security"));
		await waitFor(() => expect(screen.getByRole("heading", { name: "This device" })).toBeTruthy());
		return port;
	}

	it("offers a backup to a device that may change hub settings", async () => {
		const port = await open();
		await waitFor(() => expect(isOff(BACK_UP)).toBe(false));
		expect(screen.getByRole("heading", { level: 3, name: "Backup" })).toBeTruthy();
		fireEvent.click(button("Audit log"));
		await waitFor(() => expect(port?.watching).toBe(0));
	});

	it("tells any other device where to back up", async () => {
		const port = await open(without("admin"));
		expect(
			screen.getByText("Back up your hub on a device that may change hub settings."),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: BACK_UP })).toBeNull();
		expect(port?.asked).toEqual([]);
	});

	it.each([
		[
			"a device that isn't confirmed",
			{ ...status, confirmed: false, capabilities: [] },
			fakeBackups(backupState()),
		],
		["a page without the native app", status, null],
	])("says nothing about backups to %s", async (_name, access, port) => {
		await open(access, port);
		expect(screen.queryByRole("heading", { name: "Backup" })).toBeNull();
	});
});
