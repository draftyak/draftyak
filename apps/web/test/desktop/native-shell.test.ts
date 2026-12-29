import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopShell } from "../../src/desktop/desktop-bridge.ts";
import { nativeShell } from "../../src/desktop/native-shell.ts";

const native = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => native);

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
		native.invoke.mockResolvedValueOnce({ mode });
		const state = await shell().state();
		expect(state).toEqual({ mode });
		expect(Object.isFrozen(state)).toBe(true);
		expect(native.invoke).toHaveBeenCalledExactlyOnceWith("shell_state");
	});

	it.each(["hub", "connect"] as const)("sends only the chosen %s mode", async (mode) => {
		native.invoke.mockResolvedValueOnce({ mode });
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
		{ mode: undefined },
		{ mode: "ready" },
		{ mode: "hub", approved: true },
		{ mode: { hub: true } },
		{ kind: "hub" },
	])("refuses the malformed native answer %j", async (answer) => {
		native.invoke.mockResolvedValue(answer);
		await expect(shell().state()).rejects.toThrow("Shell state unavailable");
		await expect(shell().selectMode("hub")).rejects.toThrow("Shell state unavailable");
	});

	it("passes on a native refusal instead of a local success", async () => {
		native.invoke.mockRejectedValueOnce(new Error("DYTEST refused"));
		await expect(shell().selectMode("hub")).rejects.toThrow("DYTEST refused");
		expect(native.invoke).toHaveBeenCalledTimes(1);
	});

	it.each([null, "connect"] as const)("refuses an answer that names mode %s", async (mode) => {
		native.invoke.mockResolvedValueOnce({ mode });
		await expect(shell().selectMode("hub")).rejects.toThrow("Shell choice unavailable");
	});

	it("refuses an unknown mode before it calls the native app", async () => {
		await expect(shell().selectMode("launch" as "hub")).rejects.toThrow("Shell mode unavailable");
		expect(native.invoke).not.toHaveBeenCalled();
	});
});
