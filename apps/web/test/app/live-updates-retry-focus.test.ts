import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { LiveUpdatesStatus } from "../../src/app/LiveUpdatesStatus.tsx";
import type { EventSessionState } from "../../src/platform/event-session.ts";

afterEach(cleanup);

function state(status: EventSessionState["connection"]["status"]): EventSessionState {
	return {
		connection: { status, attempt: 1, delayMs: null },
		refresh: { status: "waiting", cursor: null },
	};
}

it.each([
	["connecting", "Connecting live updates."],
	["closed", "Live updates closed."],
] as const)("keeps keyboard focus in live updates when Retry disappears on %s", (status, text) => {
	const retry = vi.fn();
	const view = render(createElement(LiveUpdatesStatus, { state: state("waiting"), retry }));
	const button = screen.getByRole("button", { name: "Retry updates" });
	button.focus();
	fireEvent.click(button);
	expect(retry).toHaveBeenCalledOnce();

	view.rerender(createElement(LiveUpdatesStatus, { state: state(status), retry }));
	expect(screen.queryByRole("button", { name: "Retry updates" })).toBeNull();
	expect(document.activeElement).toBe(screen.getByText(text));
});

it("keeps focus on connection details when an automatic reconnect removes Retry", () => {
	const retry = vi.fn();
	const view = render(createElement(LiveUpdatesStatus, { state: state("waiting"), retry }));
	const summary = screen.getByText("Connection details", { selector: "summary" });
	summary.focus();

	view.rerender(createElement(LiveUpdatesStatus, { state: state("connecting"), retry }));
	expect(document.activeElement).toBe(summary);
	expect(retry).not.toHaveBeenCalled();
});
