// @vitest-environment node

import { afterEach, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

const originalArgv = process.argv;

afterEach(() => {
	process.argv = originalArgv;
	spawn.mockClear();
	vi.resetModules();
});

it.each([
	{ label: "no browser selection", args: [] },
	{ label: "a duplicate browser", args: ["chromium", "chromium"] },
	{ label: "an unsupported browser", args: ["chromium", "firefox"] },
	{ label: "an installer option", args: ["webkit", "--with-deps"] },
])("refuses $label before starting Playwright", async ({ args }) => {
	process.argv = [process.execPath, "DYTEST-browser-install", ...args];
	await expect(import("../e2e/install.ts")).rejects.toThrow(
		"Select chromium and/or webkit explicitly",
	);
	expect(spawn).not.toHaveBeenCalled();
});
