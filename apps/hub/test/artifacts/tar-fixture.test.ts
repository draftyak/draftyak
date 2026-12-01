import { expect, it } from "vitest";
import { makeTar } from "./fixtures.ts";

it.each([
	["name", { name: "package/\u0141.mjs" }],
	["prefix", { name: "a.mjs", prefix: "packag\u00e9" }],
	["link target", { name: "package/a.mjs", linkname: "\ud800" }],
	["type", { name: "package/a.mjs", type: "\u0130" }],
] as const)("rejects non-ASCII characters in a USTAR %s", (_label, entry) => {
	expect(() => makeTar([entry])).toThrow("fixture field must be ASCII");
});

it("keeps exact-width ASCII header fields and UTF-8 payload bytes", () => {
	const name = "n".repeat(100);
	const prefix = "p".repeat(155);
	const body = "DYTEST \u00a5";
	const tar = makeTar([{ name, prefix, body }]);
	const payload = Buffer.from(body, "utf8");

	expect(tar.subarray(0, 100).toString("ascii")).toBe(name);
	expect(tar.subarray(345, 500).toString("ascii")).toBe(prefix);
	expect(tar.subarray(512, 512 + payload.length)).toEqual(payload);
});
