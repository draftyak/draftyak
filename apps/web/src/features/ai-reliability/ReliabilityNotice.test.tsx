import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReliabilityNotice } from "./ReliabilityNotice.tsx";

afterEach(cleanup);

describe("ReliabilityNotice", () => {
	it("says that suggestions can be wrong and that sending needs the owner's review and PIN", () => {
		render(<ReliabilityNotice />);

		const notice = screen.getByRole("note", { name: "AI reliability" });
		expect(notice.textContent).toBe(
			"AI suggestions can be wrong or incomplete, so check each one. No message is sent until you review it and approve it with your PIN.",
		);
	});

	it("offers nothing to click, accept or dismiss", () => {
		render(<ReliabilityNotice />);

		const notice = screen.getByRole("note", { name: "AI reliability" });
		const controls =
			"a, button, input, select, textarea, details, summary, [tabindex], [contenteditable]";
		expect(notice.matches(controls)).toBe(false);
		expect(notice.querySelector(controls)).toBeNull();
	});
});
