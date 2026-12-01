import path from "node:path";
import { expect, it } from "vitest";
import { cacheDir } from "../repo.ts";

it("ignores a relative XDG cache root", () => {
	expect(cacheDir({ XDG_CACHE_HOME: "relative-xdg" })).toBe(cacheDir({}));
});

it("uses an absolute XDG cache root on non-Windows", () => {
	const root = path.resolve("fixture-xdg");
	const expected = process.platform === "win32" ? cacheDir({}) : path.join(root, "draftyak");
	expect(cacheDir({ XDG_CACHE_HOME: root })).toBe(expected);
});

it("retains the explicit DraftYak cache override and requires it to be absolute", () => {
	const root = path.resolve("fixture-cache");
	expect(cacheDir({ DRAFTYAK_CACHE_DIR: root, XDG_CACHE_HOME: "unused" })).toBe(root);
	expect(() => cacheDir({ DRAFTYAK_CACHE_DIR: "relative-draftyak" })).toThrow(
		"DRAFTYAK_CACHE_DIR must be absolute",
	);
});
