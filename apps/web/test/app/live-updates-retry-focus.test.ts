import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { LiveUpdatesStatus } from "../../src/app/LiveUpdatesStatus.tsx";
import type { EventSessionState } from "../../src/platform/event-session.ts";

type Connection = EventSessionState["connection"]["status"];
type Refresh = EventSessionState["refresh"]["status"];

afterEach(cleanup);

function state(connection: Connection, refresh: Refresh = "waiting"): EventSessionState {
	return {
		connection: { status: connection, attempt: 1, delayMs: null },
		refresh: { status: refresh, cursor: null },
	};
}

function start(connection: Connection, refresh: Refresh) {
	const retry = vi.fn();
	const view = render(
		createElement(LiveUpdatesStatus, { state: state(connection, refresh), retry }),
	);
	const show = (nextConnection: Connection, nextRefresh: Refresh) =>
		view.rerender(
			createElement(LiveUpdatesStatus, { state: state(nextConnection, nextRefresh), retry }),
		);
	return { retry, show };
}

function pressRetry(): void {
	const button = screen.getByRole("button", { name: "Retry updates" });
	button.focus();
	fireEvent.click(button);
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

it.each([
	["refresh result when the stream stays open", "streaming", [], "Refreshing data."],
	[
		"connection status when Retry reconnects the stream",
		"waiting",
		["connecting", "streaming"],
		"Live update stream connected.",
	],
	[
		"connection status when Retry reconnects the stream in one step",
		"waiting",
		[],
		"Live update stream connected.",
	],
	[
		"connection status when the stream drops after Retry",
		"streaming",
		["waiting", "connecting", "streaming"],
		"Live update stream connected.",
	],
] as const)(
	"moves focus to the %s and keeps it until updates close",
	(_target, connection, next, text) => {
		const { retry, show } = start(connection, "unavailable");
		pressRetry();
		expect(retry).toHaveBeenCalledOnce();
		for (const status of next) {
			show(status, "unavailable");
			expect(document.activeElement).toBe(screen.getByRole("button", { name: "Retry updates" }));
		}

		show("streaming", "refreshing");
		expect(screen.queryByRole("button", { name: "Retry updates" })).toBeNull();
		const focused = screen.getByText(text);
		expect(document.activeElement).toBe(focused);
		show("streaming", "current");
		expect(document.activeElement).toBe(focused);

		show("closed", "closed");
		expect(document.activeElement).toBe(screen.getByText("Live updates closed."));
	},
);

it("moves focus to the refresh result when Retry is pressed again after a reconnect", () => {
	const { retry, show } = start("waiting", "unavailable");
	pressRetry();
	show("streaming", "unavailable");
	pressRetry();
	expect(retry).toHaveBeenCalledTimes(2);

	show("streaming", "refreshing");
	expect(document.activeElement).toBe(screen.getByText("Refreshing data."));
});

it("moves focus to the refresh result when a data refresh restarts without a press", () => {
	const { retry, show } = start("connecting", "waiting");
	show("streaming", "refreshing");
	show("streaming", "unavailable");
	screen.getByRole("button", { name: "Retry updates" }).focus();

	show("streaming", "refreshing");
	expect(document.activeElement).toBe(screen.getByText("Refreshing data."));
	expect(retry).not.toHaveBeenCalled();
});

it("keeps focus in live updates when a refresh fails again and then closes", () => {
	const { show } = start("streaming", "unavailable");
	pressRetry();
	show("streaming", "refreshing");
	show("streaming", "unavailable");
	expect(screen.getByRole("button", { name: "Retry updates" })).toBeTruthy();
	expect(document.activeElement).toBe(screen.getByText("Live update refresh unavailable."));

	show("streaming", "closed");
	expect(document.activeElement).toBe(screen.getByText("Live updates closed."));
});

it("leaves focus on a control that took it after Retry was pressed", () => {
	const { show } = start("streaming", "unavailable");
	pressRetry();
	const summary = screen.getByText("Connection details", { selector: "summary" });
	summary.focus();

	show("streaming", "refreshing");
	expect(document.activeElement).toBe(summary);
});

it("leaves focus on a control that takes it as Retry disappears", () => {
	const page = (refresh: Refresh, field: boolean) =>
		createElement(
			"div",
			null,
			field ? createElement("input", { ref: (input) => input?.focus() }) : null,
			createElement(LiveUpdatesStatus, { state: state("streaming", refresh), retry: () => {} }),
		);
	const view = render(page("unavailable", false));
	pressRetry();

	view.rerender(page("refreshing", true));
	expect(document.activeElement).toBe(screen.getByRole("textbox"));
});

it("leaves focus on the page when the user moves it off the refresh result", () => {
	const { show } = start("streaming", "unavailable");
	pressRetry();
	show("streaming", "refreshing");
	const result = screen.getByText("Refreshing data.");
	expect(document.activeElement).toBe(result);
	result.blur();

	show("streaming", "current");
	expect(document.activeElement).toBe(document.body);
});

it("takes no focus when Retry disappears without having it", () => {
	const { show } = start("waiting", "unavailable");
	show("streaming", "refreshing");
	expect(document.activeElement).toBe(document.body);
});
