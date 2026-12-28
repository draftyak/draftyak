import { act, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
// The entry's modules load here, outside the test's time limit.
import "../../src/desktop/create-desktop-page.tsx";
import { shellState } from "./shell-fixture.ts";

const native = vi.hoisted(() => {
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
	return { invoke: vi.fn(), isTauri: () => true, Channel: class {} };
});
vi.mock("@tauri-apps/api/core", () => native);

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function pagehide(persisted: boolean): void {
	window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted }));
}
async function settle(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 12; turn++) await new Promise<void>((done) => setImmediate(done));
	});
}

it("starts with what the app says and reaches the hub through the app alone", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("DYTEST network"));
	native.invoke.mockImplementation(async (command: string) =>
		command === "shell_state" ? shellState({ hub: "ready", device: "confirmed" }) : null,
	);
	const element = document.body.appendChild(document.createElement("div"));
	element.id = "root";
	try {
		await act(async () => {
			await import("../../src/desktop/main.tsx");
		});
		await settle();
		expect(screen.getByRole("heading", { name: "No connection to your hub" })).toBeTruthy();
		expect(new Set(native.invoke.mock.calls.map(([command]) => command))).toEqual(
			new Set(["shell_watch", "shell_state", "hub_request", "hub_events"]),
		);
		expect(network).not.toHaveBeenCalled();
		act(() => pagehide(true));
		expect(element.childElementCount).toBeGreaterThan(0);
		act(() => pagehide(false));
		expect(element.childElementCount).toBe(0);
		const asked = native.invoke.mock.calls.length;
		await settle();
		expect(native.invoke).toHaveBeenCalledTimes(asked);
	} finally {
		element.remove();
	}
});
