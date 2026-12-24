import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { npmFixture } from "./npm-fixture.ts";
import { removeFixture } from "./temp.ts";

vi.mock("../../bundle-hub/src/hub-migrations.ts", () => ({ HUB_MIGRATION_FILES: [] }));
vi.mock("../../bundle-hub/src/inventory.ts", () => ({
	inventoryOf: () => {
		throw new Error("Unexpected inventory work after the copy failure");
	},
}));
vi.mock("../../bundle-hub/src/launcher.ts", () => ({
	canonicalLauncher: () => {
		throw new Error("Unexpected launcher work after the copy failure");
	},
}));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return { ...fs, copyFileSync: vi.fn(fs.copyFileSync), mkdtempSync: vi.fn(fs.mkdtempSync) };
});

it("removes the allocated fixture root after a setup error and preserves the error", () => {
	const setupError = new Error("Synthetic license copy failed");
	vi.mocked(copyFileSync).mockImplementationOnce(() => {
		throw setupError;
	});
	const allocated = () => vi.mocked(mkdtempSync).mock.results.at(-1)?.value;
	try {
		expect(() => npmFixture()).toThrow(setupError);
		const root = allocated();
		if (typeof root !== "string") throw new Error("Expected an allocated fixture root");
		expect(existsSync(root)).toBe(false);
	} finally {
		const root = allocated();
		if (typeof root === "string" && existsSync(root)) {
			removeFixture(root, path.resolve(import.meta.dirname, "../.cache"), "npm-fixture-");
		}
	}
});
