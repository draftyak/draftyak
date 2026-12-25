import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopShell } from "../../src/desktop/desktop-bridge.ts";
import { nativeShell } from "../../src/desktop/native-shell.ts";

const native = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);

const answer = (mode: unknown) => ({ mode, hub: "off", code: null, device: "none" });

function shell(): DesktopShell {
	native.isTauri.mockReturnValueOnce(true);
	const present = nativeShell();
	if (present === null) throw new Error("DYTEST no native shell");
	return present;
}

beforeEach(() => vi.resetAllMocks());

describe("native shell", () => {
	it("is missing in a browser and calls nothing there", () => {
		native.isTauri.mockReturnValueOnce(false);
		expect(nativeShell()).toBeNull();
		expect(native.invoke).not.toHaveBeenCalled();
	});

	it.each([null, "hub", "connect"] as const)("reads the native mode %s", async (mode) => {
		native.invoke.mockResolvedValueOnce(answer(mode));
		const state = await shell().state();
		expect(state).toEqual({ mode });
		expect(Object.isFrozen(state)).toBe(true);
		expect(native.invoke).toHaveBeenCalledExactlyOnceWith("shell_state");
	});

	it.each([
		{ hub: "starting" },
		{ hub: "opening" },
		{ hub: "ready", device: "confirmed" },
		{ hub: "ready", device: "unconfirmed" },
		{ hub: "waiting", device: "changed" },
		{ hub: "failed", code: "HUB_ENDED_TOO_OFTEN", device: "locked" },
	])("reads the mode of a hub that is %j", async (part) => {
		native.invoke.mockResolvedValueOnce({ ...answer("hub"), ...part });
		await expect(shell().state()).resolves.toEqual({ mode: "hub" });
	});

	it.each(["hub", "connect"] as const)("sends only the chosen %s mode", async (mode) => {
		native.invoke.mockResolvedValueOnce(answer(mode));
		await expect(shell().selectMode(mode)).resolves.toEqual({ mode });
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
		answer(undefined),
		answer("ready"),
		answer({ hub: true }),
		{ ...answer("hub"), approved: true },
		{ ...answer("hub"), hub: "running" },
		{ ...answer("hub"), hub: null },
		{ ...answer("hub"), code: "" },
		{ ...answer("hub"), code: "DYTEST <b>" },
		{ ...answer("hub"), device: null },
		{ ...answer("hub"), device: "ready" },
	])("refuses the malformed native answer %j", async (malformed) => {
		native.invoke.mockResolvedValue(malformed);
		await expect(shell().state()).rejects.toThrow("Shell state unavailable");
		await expect(shell().selectMode("hub")).rejects.toThrow("Shell state unavailable");
	});

	it("passes on a native refusal instead of a local success", async () => {
		native.invoke.mockRejectedValueOnce(new Error("DYTEST refused"));
		await expect(shell().selectMode("hub")).rejects.toThrow("DYTEST refused");
		expect(native.invoke).toHaveBeenCalledTimes(1);
	});

	it.each([null, "connect"] as const)("refuses an answer that names mode %s", async (mode) => {
		native.invoke.mockResolvedValueOnce(answer(mode));
		await expect(shell().selectMode("hub")).rejects.toThrow("Shell choice unavailable");
	});

	it("refuses an unknown mode before it calls the native app", async () => {
		await expect(shell().selectMode("launch" as "hub")).rejects.toThrow("Shell mode unavailable");
		expect(native.invoke).not.toHaveBeenCalled();
	});
});
