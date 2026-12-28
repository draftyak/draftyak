import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DesktopShell,
	DesktopShellError,
	type ShellDevice,
	type ShellHub,
	type ShellMode,
	type ShellState,
} from "../../src/desktop/desktop-bridge.ts";
import { nativeShell } from "../../src/desktop/native-shell.ts";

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

const MODES: readonly (ShellMode | null)[] = [null, "hub", "connect"];
const HUBS: readonly ShellHub[] = ["off", "starting", "opening", "ready", "waiting", "failed"];
const DEVICES: readonly ShellDevice[] = ["none", "unconfirmed", "confirmed", "locked", "changed"];
const state = (changes: Partial<ShellState> = {}): ShellState => ({
	mode: "hub",
	hub: "starting",
	code: null,
	device: "none",
	...changes,
});

function shell(): DesktopShell {
	native.isTauri.mockReturnValueOnce(true);
	const present = nativeShell();
	if (present === null) throw new Error("DYTEST no native shell");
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

beforeEach(() => vi.resetAllMocks());

describe("native shell", () => {
	it("is missing in a browser and calls nothing there", () => {
		native.isTauri.mockReturnValueOnce(false);
		expect(nativeShell()).toBeNull();
		expect(native.invoke).not.toHaveBeenCalled();
	});

	it("reads every state that the native app can report", async () => {
		for (const mode of MODES)
			for (const hub of HUBS)
				for (const device of DEVICES) {
					const answer = state({ mode, hub, device, code: hub === "failed" ? "HUB_LOCKED" : null });
					native.invoke.mockResolvedValueOnce({ ...answer });
					const read = await shell().state();
					expect(read).toEqual(answer);
					expect(Object.isFrozen(read)).toBe(true);
				}
		expect(native.invoke).toHaveBeenLastCalledWith("shell_state");
		expect(native.invoke).toHaveBeenCalledTimes(MODES.length * HUBS.length * DEVICES.length);
	});

	it.each([
		["retry", "shell_retry"],
		["openSetup", "shell_open_setup"],
		["openRestore", "shell_open_restore"],
		["openPairing", "shell_open_pairing"],
		["forget", "shell_forget"],
	] as const)("sends %s without anything in it", async (method, command) => {
		native.invoke.mockResolvedValueOnce(state());
		await expect(shell()[method]()).resolves.toEqual(state());
		expect(native.invoke).toHaveBeenCalledExactlyOnceWith(command);
	});

	it.each(["hub", "connect"] as const)("sends only the chosen %s mode", async (mode) => {
		native.invoke.mockResolvedValueOnce(state({ mode }));
		await expect(shell().selectMode(mode)).resolves.toEqual(state({ mode }));
		expect(native.invoke).toHaveBeenCalledExactlyOnceWith("shell_select_mode", { mode });
	});

	it.each([
		null,
		undefined,
		"hub",
		[],
		["hub"],
		{},
		{ mode: "hub" },
		{ ...state(), mode: undefined },
		{ ...state(), mode: "ready" },
		{ ...state(), mode: { hub: true } },
		{ ...state(), hub: "running" },
		{ ...state(), hub: null },
		{ ...state(), device: "approved" },
		{ ...state(), code: "" },
		{ ...state(), code: "a private path" },
		{ ...state(), code: 7 },
		{ ...state(), code: `C${"X".repeat(64)}` },
		{ ...state(), approved: true },
		{ kind: "hub", hub: "ready", code: null, device: "none" },
	])("refuses the malformed native answer %j", async (answer) => {
		native.invoke.mockResolvedValue(answer);
		const { state: read, selectMode, retry, openSetup, openPairing, forget } = shell();
		for (const call of [read, () => selectMode("hub"), retry, openSetup, openPairing, forget])
			expect(await codeOf(call())).toBe("SHELL_STATE_INVALID");
	});

	it("passes on the fixed code of a native refusal and nothing else", async () => {
		native.invoke.mockRejectedValueOnce("SHELL_FORBIDDEN");
		expect(await codeOf(shell().openSetup())).toBe("SHELL_FORBIDDEN");
		for (const reason of [new Error("DYTEST private"), "DYTEST private", "", undefined]) {
			native.invoke.mockRejectedValueOnce(reason);
			expect(await codeOf(shell().retry())).toBe("SHELL_UNAVAILABLE");
		}
	});

	it.each([null, "connect"] as const)("refuses an answer that names mode %s", async (mode) => {
		native.invoke.mockResolvedValueOnce(state({ mode }));
		expect(await codeOf(shell().selectMode("hub"))).toBe("SHELL_MODE_NOT_SAVED");
	});

	it("refuses an unknown mode before it calls the native app", async () => {
		expect(await codeOf(shell().selectMode("launch" as "hub"))).toBe("SHELL_MODE_INVALID");
		expect(native.invoke).not.toHaveBeenCalled();
	});

	it("tells when announcements begin and about each one until it is asked to stop", async () => {
		const begun = Promise.withResolvers<ShellState>();
		native.invoke.mockReturnValueOnce(begun.promise);
		const changed = vi.fn();
		const stop = shell().watch(changed);
		const [command, args] = native.invoke.mock.calls[0] ?? [];
		expect(command).toBe("shell_watch");
		expect(Object.keys(args)).toEqual(["channel"]);
		await Promise.resolve();
		expect(changed).not.toHaveBeenCalled();
		begun.resolve(state());
		await begun.promise;
		expect(changed.mock.calls).toEqual([[]]);
		args.channel.receive(null);
		args.channel.receive({ hub: "ready" });
		expect(changed.mock.calls).toEqual([[], [], []]);
		stop();
		args.channel.receive(null);
		expect(changed).toHaveBeenCalledTimes(3);
	});

	it("tells nothing when announcements begin only after the stop", async () => {
		const begun = Promise.withResolvers<ShellState>();
		native.invoke.mockReturnValueOnce(begun.promise);
		const changed = vi.fn();
		shell().watch(changed)();
		begun.resolve(state());
		await begun.promise;
		expect(changed).not.toHaveBeenCalled();
	});

	it("goes on without announcements when the native app has none", async () => {
		native.invoke.mockRejectedValueOnce("SHELL_IPC_FORBIDDEN");
		const changed = vi.fn();
		const stop = shell().watch(changed);
		await Promise.resolve();
		stop();
		expect(changed).not.toHaveBeenCalled();
	});
});
