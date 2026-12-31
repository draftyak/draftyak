import { act, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
// The entry's modules load here, outside the test's time limit.
import "../src/app/mount-application.tsx";

const load = vi.hoisted(() => vi.fn(() => Promise.reject(new Error("DYTEST module"))));
vi.mock("../src/app/compositions.ts", () => ({ loadComposition: load }));
vi.hoisted(() => {
	globalThis.EventTarget = Object.getPrototypeOf(AbortSignal.prototype).constructor;
	window.scrollTo = () => {};
});

function pagehide(persisted: boolean): void {
	window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted }));
}

it("ships a page without a hub, whatever its address, storage or messages say", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("DYTEST network"));
	window.history.replaceState(null, "", "/?platform=https://hub.example.test/#/review");
	window.localStorage.setItem("platform", "https://hub.example.test/");
	const element = document.createElement("div");
	element.id = "root";
	document.body.append(element);
	try {
		await act(async () => {
			await import("../src/main.tsx");
		});
		await act(async () => {
			window.postMessage({ platform: "https://hub.example.test/" }, "*");
			await new Promise<void>((done) => setImmediate(done));
		});
		const main = within(screen.getByRole("main"));
		expect(main.getByRole("alert").textContent).toMatch(/^The hub can't be reached\./);
		expect(network).not.toHaveBeenCalled();
		expect(load).toHaveBeenCalledExactlyOnceWith();

		act(() => pagehide(true));
		expect(element.childElementCount).toBe(1);
		act(() => pagehide(false));
		expect(element.childElementCount).toBe(0);
	} finally {
		window.localStorage.clear();
		element.remove();
		vi.unstubAllGlobals();
	}
});
