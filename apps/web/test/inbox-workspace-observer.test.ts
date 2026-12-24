// @vitest-environment node

import { expect, it, vi } from "vitest";
import { installInboxWorkspaceObserver } from "../e2e/inbox-workspace-observer.ts";

it("counts fixture CSP violations without counting unrelated events", () => {
	const fixtureWindow = new EventTarget() as EventTarget & {
		readonly inboxWorkspaceCspCountForTest: number;
	};
	vi.stubGlobal("window", fixtureWindow);
	try {
		installInboxWorkspaceObserver();
		expect(fixtureWindow.inboxWorkspaceCspCountForTest).toBe(0);

		fixtureWindow.dispatchEvent(new Event("resize"));
		expect(fixtureWindow.inboxWorkspaceCspCountForTest).toBe(0);

		fixtureWindow.dispatchEvent(new Event("securitypolicyviolation"));
		expect(fixtureWindow.inboxWorkspaceCspCountForTest).toBe(1);
		fixtureWindow.dispatchEvent(new Event("securitypolicyviolation"));
		expect(fixtureWindow.inboxWorkspaceCspCountForTest).toBe(2);
	} finally {
		vi.unstubAllGlobals();
	}
});
