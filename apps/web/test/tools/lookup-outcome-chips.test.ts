import type { ToolRunStatus } from "@draftyak/protocol/entities";
import { cleanup, render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { LookupOutcomeChips } from "../../src/tools/LookupOutcomeChips.tsx";

afterEach(cleanup);

describe("lookup outcome chips", () => {
	it("shows each distinct outcome as text in first occurrence order", () => {
		const statuses: readonly ToolRunStatus[] = [
			"quarantined",
			"ok",
			"denied",
			"ok",
			"cached",
			"error",
			"timeout",
			"denied",
			"skipped",
		];
		const labels = [
			"Quarantined",
			"Completed",
			"Denied",
			"Cached",
			"Error",
			"Timed out",
			"Skipped",
		];
		render(createElement(LookupOutcomeChips, { statuses }));
		const outcomes = within(screen.getByRole("list", { name: "Lookup outcomes" }));
		expect(outcomes.getAllByRole("listitem").map((chip) => chip.textContent)).toEqual(labels);
		expect(outcomes.queryByRole("button")).toBeNull();
		expect(outcomes.queryByRole("link")).toBeNull();
	});

	it("renders no outcome list for empty statuses", () => {
		const statuses: readonly ToolRunStatus[] = [];
		render(createElement(LookupOutcomeChips, { statuses }));
		expect(screen.queryByRole("list", { name: "Lookup outcomes" })).toBeNull();
	});
});
