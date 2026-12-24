import { act, screen } from "@testing-library/react";
import { expect, it } from "vitest";

function pagehide(persisted: boolean): void {
	window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted }));
}

it("keeps the virtual list fixture mounted in the back-forward cache and disposes it on exit", async () => {
	const element = document.createElement("div");
	element.id = "root";
	document.body.append(element);
	try {
		await act(async () => {
			await import("../e2e/virtual-list-fixture.tsx");
		});
		const heading = screen.getByRole("heading", { name: "Virtual conversation list fixture" });

		act(() => pagehide(true));
		expect(element.contains(heading)).toBe(true);

		act(() => pagehide(false));
		expect(element.childElementCount).toBe(0);
	} finally {
		act(() => pagehide(false));
		element.remove();
	}
});
