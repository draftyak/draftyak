import { expect, it } from "vitest";
import { boundedText } from "../src/shared.ts";

it("counts Unicode code points at the inclusive character limit", () => {
	expect(boundedText("abc", 3)).toBe(true);
	expect(boundedText("abc", 2)).toBe(false);
	expect(boundedText("a😀b", 3)).toBe(true);
	expect(boundedText("a😀b", 2)).toBe(false);
	expect(boundedText("😀😀", 2)).toBe(true);
});

it("rejects unpaired surrogates even within the code unit limit", () => {
	expect(boundedText("a\ud800", 2)).toBe(false);
	expect(boundedText("\udc00b", 2)).toBe(false);
	expect(boundedText("\ud800\udc00", 1)).toBe(true);
});
